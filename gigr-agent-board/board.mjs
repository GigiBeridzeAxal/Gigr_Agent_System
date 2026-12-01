#!/usr/bin/env node
// Gigr Agent System board: owner / request / return workflow for every agent.
// Repo GigiBeridzeAxal/Gigr_Agent_System, project board #5. Nothing else is touched.
//
// Flow:  Requested --(Gigi assigns)--> Assigned --start--> In Progress --return--> Returned --done--> Done
//                                                     ^                              |
//                                                     +----------- reject -----------+
//
//   node board.mjs request --as builder --for performance --title "Measure /Messages after PR 812" --body-file req.md [--parent 1] [--section "Gigr Performance"]
//   node board.mjs request --as builder --for builder --issue 14 --note "I can fix this"          (ask for an existing ticket)
//   node board.mjs assign  --issue 14 --to builder [--note ...]          (ONLY on Gigi's instruction)
//   node board.mjs check   --as builder --issue 14                       (exit 0 = you may touch it)
//   node board.mjs start   --as builder --issue 14
//   node board.mjs return  --as performance --issue 20 --body-file results.md   (hands it back to the requester)
//   node board.mjs done    --as builder --issue 20 [--note ...]          (requester accepts; closes the issue)
//   node board.mjs reject  --as builder --issue 20 --note "p95 still 3 s on /Messages"  (back to the worker)
//   node board.mjs mine    --as performance          (what this role holds now)
//   node board.mjs requests                          (open requests waiting for Gigi)
//   node board.mjs show    --issue 14
//   node board.mjs sync    --issue 14 | --all     (rewrite the Owner / Requested / Returns-to block in the description)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const OWNER = 'GigiBeridzeAxal';
export const REPO = `${OWNER}/Gigr_Agent_System`;
export const PROJECT = '5';
export const ROLES = {
  gigi: 'Gigi (owner)', owner: 'Gigi (owner)',
  performance: 'Performance Agent', perf: 'Performance Agent',
  builder: 'Builder', implementer: 'Builder', reviewer: 'Reviewer', designer: 'Designer', tester: 'Tester', analyst: 'Analyst',
};
export const role = (r) => {
  if (!r) return null;
  const k = String(r).toLowerCase().replace(/\s*\(owner\)|\s*agent/g, '').trim();
  const v = ROLES[k] || Object.values(ROLES).find((x) => x.toLowerCase() === String(r).toLowerCase());
  if (!v) throw new Error(`unknown role "${r}". Roles: ${[...new Set(Object.values(ROLES))].join(', ')}`);
  return v;
};

const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 32 << 20 }).trim();
const ghJson = (...a) => JSON.parse(gh(...a) || 'null');

let cache = null;
function meta() {
  if (cache) return cache;
  const q = `query{user(login:"${OWNER}"){projectV2(number:${PROJECT}){id fields(first:50){nodes{... on ProjectV2FieldCommon{id name} ... on ProjectV2SingleSelectField{options{id name}}}}}}}`;
  const p = ghJson('api', 'graphql', '-f', `query=${q}`).data.user.projectV2;
  cache = { projectId: p.id, fields: Object.fromEntries(p.fields.nodes.map((f) => [f.name, f])) };
  return cache;
}

// Current board state of one issue: item id + field values by field name.
export function item(number) {
  const q = `query{repository(owner:"${OWNER}",name:"Gigr_Agent_System"){issue(number:${number}){id url title state projectItems(first:10){nodes{id project{number} fieldValues(first:30){nodes{
    ... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2FieldCommon{name}}}
    ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2FieldCommon{name}}}}}}}}}}`;
  const issue = ghJson('api', 'graphql', '-f', `query=${q}`).data.repository.issue;
  if (!issue) throw new Error(`issue #${number} not found in ${REPO}`);
  let node = issue.projectItems.nodes.find((n) => String(n.project.number) === PROJECT);
  if (!node) {
    const added = ghJson('project', 'item-add', PROJECT, '--owner', OWNER, '--url', issue.url, '--format', 'json');
    node = { id: added.id, fieldValues: { nodes: [] } };
  }
  const values = Object.fromEntries(node.fieldValues.nodes.filter((v) => v.field).map((v) => [v.field.name, v.name ?? v.text]));
  return { number: Number(number), url: issue.url, title: issue.title, state: issue.state, itemId: node.id, values };
}

export function set(itemId, values) {
  const { projectId, fields } = meta();
  for (const [name, value] of Object.entries(values)) {
    if (value == null) continue;
    const f = fields[name];
    if (!f) throw new Error(`board has no field "${name}"`);
    if (f.options) {
      const opt = f.options.find((o) => o.name.toLowerCase() === String(value).toLowerCase());
      if (!opt) throw new Error(`field "${name}" has no option "${value}"`);
      gh('project', 'item-edit', '--project-id', projectId, '--id', itemId, '--field-id', f.id, '--single-select-option-id', opt.id);
    } else {
      gh('project', 'item-edit', '--project-id', projectId, '--id', itemId, '--field-id', f.id, '--text', String(value));
    }
  }
}

const log = (n, text) => gh('issue', 'comment', String(n), '-R', REPO, '--body', text);
const labels = (n, add = [], remove = []) => {
  const a = ['issue', 'edit', String(n), '-R', REPO];
  if (add.length) a.push('--add-label', add.join(','));
  if (remove.length) a.push('--remove-label', remove.join(','));
  if (add.length || remove.length) { try { gh(...a); } catch { /* label already absent */ } }
};
const WORKING = ['Assigned', 'In Progress'];

// Keeps a "who needs what" block at the top of the issue description in step with the board fields.
const START = '<!-- gigr-board:start -->', END = '<!-- gigr-board:end -->';
export function syncBody(number) {
  const it = item(number);
  const v = it.values;
  const owner = v.Owner || ROLES.gigi;
  const by = v['Requested by'] || null;
  const forR = v['Requested for'] || null;
  const returnsTo = by || ROLES.gigi;   // finished work always goes back to whoever asked
  const need = by && forR
    ? `**${by}** needs this from **${forR}**.`
    : `Not requested yet. An agent can request it from Gigi's backlog.`;
  const now = {
    Requested: `Waiting for **Gigi** to assign it.`,
    Todo: ``,
    Assigned: `Assigned to **${owner}**, not started yet. Only ${owner} may work on it.`,
    'In Progress': `**${owner}** is working on it. Only ${owner} may work on it.`,
    Returned: `Finished and returned to **${owner}** to check: accept (done) or send back (reject).`,
    Done: `Accepted. Closed.`,
  }[v.Status] || '';
  const block = [START,
    '| Owner | Requested by | Requested for | Returns to | Status |',
    '|---|---|---|---|---|',
    `| **${owner}** | ${by ?? '-'} | ${forR ?? '-'} | ${v.Status === 'Done' ? '-' : returnsTo} | ${v.Status ?? '-'} |`,
    '',
    `${need} ${now}`.trim(),
    END].join('\n');
  const body = ghJson('issue', 'view', String(number), '-R', REPO, '--json', 'body').body || '';
  const re = new RegExp(`${START}[\s\S]*?${END}\n*`);
  const next = re.test(body) ? body.replace(re, block + '\n\n') : `${block}\n\n${body}`;
  if (next !== body) execFileSync('gh', ['issue', 'edit', String(number), '-R', REPO, '--body-file', '-'], { input: next, encoding: 'utf8' });
  return { number: Number(number), owner, requestedBy: by, requestedFor: forR, returnsTo, status: v.Status };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const args = Object.fromEntries(rest.reduce((a, v, i, all) => {
    if (v.startsWith('--')) a.push([v.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return a;
  }, []));
  const as = args.as ? role(args.as) : null;
  const note = args.note && args.note !== true ? `\n\n> ${args.note}` : '';
  const need = (...k) => { for (const x of k) if (!args[x]) throw new Error(`--${x} is required for ${cmd}`); };
  const out = (o) => { if (['request', 'assign', 'start', 'return', 'done', 'reject', 'set'].includes(cmd) && o.number) syncBody(o.number); console.log(JSON.stringify(o)); };

  switch (cmd) {
    case 'request': {
      need('as', 'for');
      const forRole = role(args.for);
      let it;
      if (args.issue) {
        it = item(args.issue);
        if (WORKING.includes(it.values.Status) && it.values.Owner !== as) {
          throw new Error(`#${it.number} is ${it.values.Status} with ${it.values.Owner}; ask Gigi instead of requesting it`);
        }
      } else {
        need('title', 'body-file');
        const url = gh('issue', 'create', '-R', REPO, '--title', args.title, '--body-file', args['body-file'], '--label', ['request', ...(args.label ? String(args.label).split(',') : [])].join(','), '--assignee', OWNER);
        it = item(url.split('/').pop());
        if (args.parent) {
          const childId = ghJson('api', `repos/${REPO}/issues/${it.number}`).id;
          try { gh('api', '-X', 'POST', `repos/${REPO}/issues/${args.parent}/sub_issues`, '-F', `sub_issue_id=${childId}`); } catch {}
        }
      }
      set(it.itemId, { Status: 'Requested', Owner: ROLES.gigi, 'Requested by': as, 'Requested for': forRole, Section: args.section || it.values.Section || null });
      labels(it.number, ['request'], ['returned']);
      log(it.number, `📨 **Request** from **${as}** for **${forRole}**. Waiting for Gigi to assign it.${note}`);
      return out({ number: it.number, url: it.url, status: 'Requested', requestedBy: as, requestedFor: forRole });
    }
    case 'assign': {
      need('issue', 'to');
      const to = role(args.to);
      const it = item(args.issue);
      set(it.itemId, { Owner: to, Status: 'Assigned', 'Requested for': it.values['Requested for'] || to, 'Requested by': it.values['Requested by'] || ROLES.gigi });
      labels(it.number, [], ['request', 'returned']);
      log(it.number, `✅ **Assigned** to **${to}** by Gigi. Only ${to} may work on this now.${note}`);
      return out({ number: it.number, owner: to, status: 'Assigned' });
    }
    case 'check': {
      need('as', 'issue');
      const it = item(args.issue);
      const ok = it.values.Owner === as && WORKING.includes(it.values.Status);
      out({ number: it.number, allowed: ok, owner: it.values.Owner ?? null, status: it.values.Status ?? null, requestedBy: it.values['Requested by'] ?? null });
      process.exitCode = ok ? 0 : 1;
      return;
    }
    case 'start': {
      need('as', 'issue');
      const it = item(args.issue);
      if (it.values.Owner !== as || !WORKING.includes(it.values.Status)) {
        throw new Error(`#${it.number} is ${it.values.Status ?? 'unset'} and owned by ${it.values.Owner ?? 'nobody'}; ${as} may not start it. Request it instead.`);
      }
      set(it.itemId, { Status: 'In Progress' });
      log(it.number, `🛠️ **${as}** started work.${note}`);
      return out({ number: it.number, status: 'In Progress' });
    }
    case 'return': {
      need('as', 'issue');
      const it = item(args.issue);
      if (it.values.Owner !== as || !WORKING.includes(it.values.Status)) throw new Error(`#${it.number} is not ${as}'s to return (owner ${it.values.Owner}, status ${it.values.Status})`);
      const back = it.values['Requested by'] && it.values['Requested by'] !== as ? it.values['Requested by'] : ROLES.gigi;
      if (args['body-file']) gh('issue', 'comment', String(it.number), '-R', REPO, '--body-file', args['body-file']);
      set(it.itemId, { Owner: back, Status: 'Returned' });
      labels(it.number, ['returned']);
      log(it.number, `↩️ **Returned** by **${as}** to **${back}**. Please check the result: \`done\` to accept, \`reject\` with a note to send it back.${note}`);
      return out({ number: it.number, owner: back, status: 'Returned' });
    }
    case 'done': {
      need('as', 'issue');
      const it = item(args.issue);
      if (!(as === ROLES.gigi || (it.values.Owner === as && it.values.Status === 'Returned'))) throw new Error(`only the requester holding a Returned ticket, or Gigi, can accept #${it.number}`);
      set(it.itemId, { Status: 'Done' });
      labels(it.number, [], ['returned', 'request']);
      log(it.number, `🏁 **Accepted** by **${as}**.${note}`);
      gh('issue', 'close', String(it.number), '-R', REPO, '--reason', 'completed');
      return out({ number: it.number, status: 'Done' });
    }
    case 'reject': {
      need('as', 'issue', 'note');
      const it = item(args.issue);
      if (!(it.values.Owner === as && it.values.Status === 'Returned')) throw new Error(`#${it.number} is not Returned to ${as}`);
      const worker = it.values['Requested for'] || ROLES.gigi;
      set(it.itemId, { Owner: worker, Status: 'Assigned' });
      labels(it.number, [], ['returned']);
      log(it.number, `🔁 **Sent back** by **${as}** to **${worker}**.${note}`);
      return out({ number: it.number, owner: worker, status: 'Assigned' });
    }
    case 'mine':
    case 'requests':
    case 'list': {
      const items = ghJson('project', 'item-list', PROJECT, '--owner', OWNER, '--format', 'json', '--limit', '500').items;
      const pick = (i) => ({ number: i.content?.number, title: i.title, status: i.status, owner: i.owner, requestedBy: i['requested by'] ?? i.requestedBy, requestedFor: i['requested for'] ?? i.requestedFor, section: i.section });
      let rows = items.map(pick);
      if (cmd === 'mine') { need('as'); rows = rows.filter((r) => r.owner === as && r.status !== 'Done'); }
      if (cmd === 'requests') rows = rows.filter((r) => r.status === 'Requested');
      if (args.section) rows = rows.filter((r) => r.section === args.section);
      rows.sort((a, b) => a.number - b.number).forEach((r) => console.log(`#${r.number}\t${r.status ?? '-'}\towner: ${r.owner ?? '-'}\tby: ${r.requestedBy ?? '-'}\tfor: ${r.requestedFor ?? '-'}\t${r.title}`));
      return;
    }
    case 'sync': {   // rewrite the who-needs-what block: --issue N, or --all for every board ticket
      const nums = args.all
        ? ghJson('project', 'item-list', PROJECT, '--owner', OWNER, '--format', 'json', '--limit', '500').items.map((i) => i.content?.number).filter(Boolean)
        : [args.issue];
      for (const n of nums) console.log(JSON.stringify(syncBody(n)));
      return;
    }
    case 'show': {
      need('issue');
      return out(item(args.issue));
    }
    case 'set': {   // low-level, used by other kits when filing: --issue N --Owner Builder --Status Todo ...
      need('issue');
      const it = item(args.issue);
      const vals = Object.fromEntries(Object.entries(args).filter(([k]) => !['issue'].includes(k)).map(([k, v]) => [k.replace(/_/g, ' '), ['Owner', 'Requested by', 'Requested for'].includes(k.replace(/_/g, ' ')) ? role(v) : v]));
      set(it.itemId, vals);
      return out({ number: it.number, set: vals });
    }
    default:
      console.error('commands: request, assign, check, start, return, done, reject, mine, requests, list, show, set, sync');
      process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`board: ${e.message}`); process.exitCode = 1; }
}
