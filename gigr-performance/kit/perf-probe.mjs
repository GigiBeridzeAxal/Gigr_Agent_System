#!/usr/bin/env node
// gigr-performance probe: loads Gigr pages in Playwright (one isolated context per QA bot)
// and records timing, CPU, memory, network and API-call cost for every page.
//
//   node perf-probe.mjs --pages pages.json --base https://dev.gigrlive.com \
//        --auth ./auth --out runs/<date>/frontend.json [--only fan,artist] [--repeat 3] \
//        [--endpoints <gigr-core>/AWS_BACKEND/api_endpoints.json] [--cpu 4] [--mobile] [--chrome <chrome.exe>]
//
// Output: one JSON with per-page runs (cold + warm), medians, and every API call mapped to its Lambda.
// Never point it at production; it refuses www/app/root gigrlive.com.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => {
  if (v.startsWith('--')) a.push([v.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return a;
}, []));
const BASE = (args.base || process.env.GIGR_BASE_URL || 'https://dev.gigrlive.com').replace(/\/$/, '');
const PROD = /^https?:\/\/(www\.|app\.)?gigrlive\.com$/i;
if (PROD.test(BASE)) { console.error(`Refusing production target ${BASE}`); process.exit(2); }

function loadPlaywright() {
  for (const from of [process.cwd() + '/', import.meta.url]) {
    try { return createRequire(from)('playwright'); } catch {}
  }
  try { return createRequire(process.cwd() + '/')('@playwright/test'); } catch {}
  console.error('playwright not found: run `npm i playwright` in this folder (or link gigr-core node_modules)');
  process.exit(2);
}
const { chromium, devices } = loadPlaywright();

const pages = JSON.parse(readFileSync(args.pages || new URL('./pages.json', import.meta.url), 'utf8'));
const only = args.only ? String(args.only).split(',') : null;
const repeat = Number(args.repeat || 3);
const cpu = Number(args.cpu || 1);
const authDir = args.auth || './auth';
const out = resolve(args.out || `runs/${new Date().toISOString().slice(0, 10)}/frontend.json`);

// path -> lambda map from gigr-core's api_endpoints.json ("/Hubpage/Get/{id}" style paths)
let routes = [];
if (args.endpoints && existsSync(args.endpoints)) {
  routes = JSON.parse(readFileSync(args.endpoints, 'utf8'))
    .filter((e) => e.method !== 'OPTIONS' && e.lambdaFunction)
    .map((e) => ({
      method: e.method,
      lambda: e.lambdaFunction,
      re: new RegExp('^' + e.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}/g, '[^/]+').replace(/\{[^}]+\}/g, '[^/]+') + '/?$', 'i'),
    }));
}
function lambdaFor(method, url) {
  const u = new URL(url);
  const path = u.pathname.replace(/^\/(dev|gigi2?|prod|app)(?=\/)/i, '');
  const hit = routes.find((r) => (r.method === method || r.method === 'ANY') && r.re.test(path));
  return hit ? hit.lambda : null;
}
const isApi = (url) => /\/\/api(test)?\.gigrlive\.com\//i.test(url);
const median = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

// Injected before any page script: collects paint, LCP, CLS and long tasks.
const VITALS = () => {
  window.__perf = { lcp: null, cls: 0, longTasks: [], fcp: null };
  const po = (type, cb) => { try { new PerformanceObserver((l) => l.getEntries().forEach(cb)).observe({ type, buffered: true }); } catch {} };
  po('largest-contentful-paint', (e) => { window.__perf.lcp = e.startTime; });
  po('layout-shift', (e) => { if (!e.hadRecentInput) window.__perf.cls += e.value; });
  po('longtask', (e) => window.__perf.longTasks.push([e.startTime, e.duration]));
  po('paint', (e) => { if (e.name === 'first-contentful-paint') window.__perf.fcp = e.startTime; });
};

async function measure(context, page, entry) {
  const api = [];
  const started = new Map();
  const errors = [];
  const onReq = (r) => started.set(r, Date.now());
  const onFin = async (r) => {
    if (!isApi(r.url()) || r.method() === 'OPTIONS') return;
    const res = await r.response().catch(() => null);
    const t = r.timing();
    api.push({
      method: r.method(), url: r.url().replace(/\?.*$/, ''), status: res?.status() ?? null,
      ms: t && t.responseEnd > 0 ? Math.round(t.responseEnd) : Date.now() - (started.get(r) || Date.now()),
      ttfbMs: t && t.responseStart > 0 ? Math.round(t.responseStart - t.requestStart) : null,
      // where the time went: waiting before the request was sent (queue, DNS, TCP/TLS) vs. server vs. download
      waitBeforeSendMs: t && t.requestStart > 0 ? Math.round(t.requestStart) : null,
      dnsMs: t && t.domainLookupEnd > 0 ? Math.round(t.domainLookupEnd - t.domainLookupStart) : 0,
      connectMs: t && t.connectEnd > 0 ? Math.round(t.connectEnd - t.connectStart) : 0,
      lambda: lambdaFor(r.method(), r.url()),
      apigwRequestId: res ? (await res.allHeaders().catch(() => ({})))['x-amzn-requestid'] ?? null : null,
    });
  };
  const onFail = (r) => { if (!isApi(r.url()) || r.method() === 'OPTIONS') return; const err = r.failure()?.errorText || ''; api.push({ method: r.method(), url: r.url().replace(/\?.*$/, ''), status: /ABORTED|cancel/i.test(err) ? 'aborted' : 'failed', error: err, lambda: lambdaFor(r.method(), r.url()) }); };
  const onErr = (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); };
  page.on('request', onReq); page.on('requestfinished', onFin); page.on('requestfailed', onFail); page.on('console', onErr);
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 300)));

  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  if (cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
  const before = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));

  const t0 = Date.now();
  let navError = null;
  try {
    await page.goto(BASE + entry.path, { waitUntil: 'load', timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    if (entry.waitFor) await page.locator(entry.waitFor).first().waitFor({ timeout: 15000 }).catch(() => { navError = `waitFor ${entry.waitFor} not visible`; });
    await page.waitForTimeout(1000);
  } catch (e) { navError = String(e.message || e).split('\n')[0]; }
  const wallMs = Date.now() - t0 - 1000;   // time until network went idle and the page settled (fixed 1 s settle wait removed)

  const after = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const d = (k) => Math.round(((after[k] ?? 0) - (before[k] ?? 0)) * 1000);
  const web = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0] || {};
    const res = performance.getEntriesByType('resource');
    const p = window.__perf || {};
    const fcp = p.fcp ?? 0;
    return {
      ttfbMs: n.responseStart ? Math.round(n.responseStart - n.requestStart) : null,
      domContentLoadedMs: n.domContentLoadedEventEnd ? Math.round(n.domContentLoadedEventEnd) : null,
      loadMs: n.loadEventEnd ? Math.round(n.loadEventEnd) : null,
      fcpMs: p.fcp != null ? Math.round(p.fcp) : null,
      lcpMs: p.lcp != null ? Math.round(p.lcp) : null,
      cls: Math.round((p.cls || 0) * 1000) / 1000,
      tbtMs: Math.round((p.longTasks || []).filter(([s]) => s >= fcp).reduce((a, [, dur]) => a + Math.max(0, dur - 50), 0)),
      longTasks: (p.longTasks || []).length,
      requests: res.length + 1,
      transferKB: Math.round((res.reduce((a, r) => a + (r.transferSize || 0), 0) + (n.transferSize || 0)) / 1024),
      jsKB: Math.round(res.filter((r) => r.initiatorType === 'script').reduce((a, r) => a + (r.transferSize || 0), 0) / 1024),
      domNodes: document.getElementsByTagName('*').length,
    };
  }).catch(() => ({}));
  await cdp.detach().catch(() => {});
  page.removeAllListeners('request'); page.removeAllListeners('requestfinished'); page.removeAllListeners('requestfailed'); page.removeAllListeners('console');
  return {
    wallMs, navError, finalUrl: page.url().replace(BASE, ''), ...web,
    cpu: { taskMs: d('TaskDuration'), scriptMs: d('ScriptDuration'), layoutMs: d('LayoutDuration'), styleMs: d('RecalcStyleDuration') },
    jsHeapMB: Math.round((after.JSHeapUsedSize || 0) / 1048576 * 10) / 10,
    api, apiCalls: api.length, apiSlowestMs: Math.max(0, ...api.map((a) => a.ms || 0)), apiErrors: api.filter((a) => a.status === 'failed' || a.status >= 400).length,
    consoleErrors: errors,
  };
}

const chromePath = args.chrome || process.env.GIGR_CHROME;   // use an already-installed Chromium if Playwright's own build is missing
const browser = await chromium.launch(chromePath ? { executablePath: chromePath } : {});
const results = { target: BASE, startedAt: new Date().toISOString(), cpuThrottle: cpu, mobile: !!args.mobile, engine: `chromium ${browser.version()}`, pages: [] };
for (const entry of pages) {
  const bot = entry.bot || null;
  if (only && !only.includes(bot || 'public')) continue;
  const state = bot ? `${authDir}/${bot}.json` : undefined;
  if (bot && !existsSync(state)) { results.pages.push({ ...entry, skipped: `no saved login ${state}` }); continue; }
  const opts = { ...(args.mobile ? devices['iPhone 14'] : {}), locale: 'en-IE', timezoneId: 'Europe/Dublin', ...(state ? { storageState: state } : {}) };
  const runs = [];
  for (let i = 0; i < repeat; i++) {
    const context = await browser.newContext(opts);       // fresh context = cold cache
    await context.addInitScript(VITALS);
    const page = await context.newPage();
    const cold = await measure(context, page, entry);
    const warm = await measure(context, page, entry);     // same context = warm cache, SPA already booted
    runs.push({ cold, warm });
    await context.close();
    process.stdout.write(`${entry.name} #${i + 1}: cold ${cold.wallMs}ms (LCP ${cold.lcpMs}) warm ${warm.wallMs}ms api ${cold.apiCalls}\n`);
  }
  const m = (which, key) => median(runs.map((r) => key.split('.').reduce((o, p) => o?.[p], r[which])));
  results.pages.push({
    ...entry, bot: bot || 'public',
    median: Object.fromEntries(['cold', 'warm'].map((w) => [w, {
      wallMs: m(w, 'wallMs'), ttfbMs: m(w, 'ttfbMs'), fcpMs: m(w, 'fcpMs'), lcpMs: m(w, 'lcpMs'), cls: m(w, 'cls'), tbtMs: m(w, 'tbtMs'),
      cpuTaskMs: m(w, 'cpu.taskMs'), cpuScriptMs: m(w, 'cpu.scriptMs'), jsHeapMB: m(w, 'jsHeapMB'), transferKB: m(w, 'transferKB'),
      requests: m(w, 'requests'), apiCalls: m(w, 'apiCalls'), apiSlowestMs: m(w, 'apiSlowestMs'), apiErrors: m(w, 'apiErrors'),
    }])),
    runs,
  });
}
results.finishedAt = new Date().toISOString();
await browser.close();
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
console.log(`wrote ${out}`);
