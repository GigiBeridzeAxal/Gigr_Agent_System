#!/usr/bin/env node
// gigr-performance CloudWatch collector (read-only). For every Lambda the browser pass hit, it runs
// CloudWatch Logs Insights over the test window and returns duration percentiles, cold starts,
// init time, memory, timeouts, errors and Mongo errors, filtered to the alias version that served the test.
//
//   node cw-lambda-stats.mjs --frontend runs/<date>/frontend.json [--lambdas A,B] \
//        [--from ISO --to ISO] [--alias dev] [--region eu-west-1] [--profile default] --out runs/<date>/backend.json
//
// Needs: aws CLI v2 signed in with read access to logs + lambda:GetAlias, and a correct system clock.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => {
  if (v.startsWith('--')) a.push([v.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return a;
}, []));
const region = args.region || 'eu-west-1';
const alias = args.alias || 'dev';
const base = ['--region', region, '--output', 'json', ...(args.profile ? ['--profile', args.profile] : [])];
const aws = (...a) => JSON.parse(execFileSync('aws', [...a, ...base], { encoding: 'utf8', maxBuffer: 64 << 20 }) || '{}');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fe = null;
if (args.frontend) fe = JSON.parse(readFileSync(args.frontend, 'utf8'));
const lambdas = new Set(args.lambdas ? String(args.lambdas).split(',') : []);
if (fe) for (const p of fe.pages) for (const r of p.runs || []) for (const w of ['cold', 'warm']) for (const c of r[w].api || []) if (c.lambda) lambdas.add(c.lambda);
lambdas.add('AuthMiddleware'); // the authorizer runs in front of almost every call
const from = Math.floor(new Date(args.from || fe?.startedAt).getTime() / 1000) - 60;
const to = Math.ceil(new Date(args.to || fe?.finishedAt || Date.now()).getTime() / 1000) + 300; // logs land late
if (!from || Number.isNaN(from)) { console.error('need --from/--to or --frontend'); process.exit(2); }

// Clock check: SigV4 fails if the PC clock is >5 min off.
try { aws('sts', 'get-caller-identity'); } catch (e) {
  const msg = String(e.stderr || e.message);
  console.error(/Signature expired|SignatureDoesNotMatch|RequestTimeTooSkewed/i.test(msg)
    ? 'AWS refused the request because this computer\'s clock is wrong. Sync Windows time (Settings > Time & language > Date & time > Sync now) and rerun.'
    : `aws CLI not usable: ${msg.split('\n')[0]}`);
  process.exit(3);
}

async function insights(groups, query) {
  const { queryId } = aws('logs', 'start-query', '--log-group-names', ...groups, '--start-time', String(from), '--end-time', String(to), '--query-string', query);
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const r = aws('logs', 'get-query-results', '--query-id', queryId);
    if (['Complete', 'Failed', 'Cancelled', 'Timeout'].includes(r.status)) {
      return (r.results || []).map((row) => Object.fromEntries(row.map((f) => [f.field, isNaN(f.value) ? f.value : Number(f.value)])));
    }
  }
  return [];
}

const REPORT = `filter @type = "REPORT" VERSION
| stats count() as invocations, pct(@duration, 50) as p50Ms, pct(@duration, 95) as p95Ms, pct(@duration, 99) as p99Ms, max(@duration) as maxMs,
        avg(@billedDuration) as avgBilledMs, sum(ispresent(@initDuration)) as coldStarts, avg(@initDuration) as avgInitMs, max(@initDuration) as maxInitMs,
        max(@maxMemoryUsed) / 1000000 as maxMemMB, max(@memorySize) / 1000000 as memMB`;
const COUNT = (re) => `filter @message like /${re}/ VERSION | stats count() as n`;
const ERR_RE = '(?i)(Task timed out|ERROR|Unhandled|Runtime\.|MongoServerError|MongoNetworkError|exceeded time limit|MaxTimeMS|ECONNRESET)';
const TIMEOUT_RE = 'Task timed out';
const DB_RE = '(?i)(MongoServerError|MongoNetworkError|exceeded time limit|MaxTimeMS|MongoServerSelectionError)';
const SAMPLE = `filter @message like /(?i)(Task timed out|MongoServerError|exceeded time limit|MaxTimeMS|ERROR)/ VERSION | fields @timestamp, @message | sort @timestamp desc | limit 5`;

const out = { region, alias, window: { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString() }, lambdas: [] };
for (const fn of [...lambdas].sort()) {
  const group = `/aws/lambda/${fn}`;
  let version = null;
  try { version = aws('lambda', 'get-alias', '--function-name', fn, '--name', alias).FunctionVersion; } catch {}
  // Log stream names look like 2026/12/01/[42]abc…; filter to the alias's version so prod traffic sharing the log group is excluded.
  // If prod and dev point at the SAME version the numbers include prod traffic: flagged below.
  let prodVersion = null;
  try { prodVersion = aws('lambda', 'get-alias', '--function-name', fn, '--name', 'prod').FunctionVersion; } catch {}
  const v = version ? `and @logStream like "[${version}]"` : '';
  const q = (s) => s.replace(' VERSION', v ? ` ${v}` : '');
  try {
    const [rep] = await insights([group], q(REPORT));
    const count = async (re) => ((await insights([group], q(COUNT(re))))[0] || {}).n || 0;
    const [errors, timeouts, dbErrors] = [await count(ERR_RE), await count(TIMEOUT_RE), await count(DB_RE)];
    const samples = await insights([group], q(SAMPLE));
    let insightsCpu = null;
    try {
      const [li] = await insights(['/aws/lambda-insights'], `filter function_name = "${fn}" | stats avg(cpu_total_time) as avgCpuMs, max(cpu_total_time) as maxCpuMs, avg(used_memory_max) as avgMemMB`);
      insightsCpu = li || null;
    } catch { /* Lambda Insights not enabled: CPU stays null */ }
    out.lambdas.push({
      fn, aliasVersion: version, prodVersion, sharedWithProd: version && version === prodVersion,
      ...(rep || { invocations: 0 }),
      errors, timeouts, dbErrors,
      cpu: insightsCpu,
      errorSamples: samples.map((s) => `${s['@timestamp']} ${String(s['@message']).replace(/\s+/g, ' ').slice(0, 300)}`),
    });
    process.stdout.write(`${fn}: ${rep?.invocations ?? 0} inv, p95 ${rep?.p95Ms ?? '-'}ms, cold ${rep?.coldStarts ?? 0}\n`);
  } catch (e) {
    out.lambdas.push({ fn, error: String(e.stderr || e.message).split('\n')[0] });
  }
}
const file = resolve(args.out || 'backend.json');
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`wrote ${file}`);
