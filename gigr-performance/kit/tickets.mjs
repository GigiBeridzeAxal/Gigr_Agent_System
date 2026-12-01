#!/usr/bin/env node
// gigr-performance tickets: files the run's tickets in GigiBeridzeAxal/Gigr_Agent_System and puts every one on
// project board #5 ("Gigr Agent System") with Section = "Gigr Performance". Only touches that repo and that board.
//
//   node tickets.mjs epic --title "Gigr Performance run 2026-12-01 (dev)" --body-file epic.md --run 2026-12-01-dev
//   node tickets.mjs page --parent <epic#> --title "[perf] Messages (artist)" --body-file page.md --page /Messages --measure Overall --run ...
//   node tickets.mjs bug  --parent <page#> --title "[perf-bug] ..." --body-file bug.md --severity High --measure Database --page /Messages --run ...
//   node tickets.mjs comment --issue <#> --body-file update.md      (re-measure results on an existing ticket)
//   epic/page: Owner = Performance Agent, Requested by = --requested-by (default gigi), Status In Progress (or --status).
//   bug: Owner = Gigi, Status Todo (backlog a Builder can request). page/bug refuse a parent the Performance Agent doesn't own.
//   When the work is finished, hand tickets back with gigr-agent-board: board.mjs return --as performance --issue <#>.
//
// Dedupe: if an OPEN issue with the exact same title exists, it is reused (body left alone, comment added with --body-file).
// Prints the issue number and URL as JSON on the last line.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OWNER = 'GigiBeridzeAxal';
const REPO = `${OWNER}/Gigr_Agent_System`;
const PROJECT = '5';
const SECTION = 'Gigr Performance';

const [cmd, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(rest.reduce((a, v, i, all) => {
  if (v.startsWith('--')) a.push([v.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return a;
}, []));
const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 32 << 20 }).trim();
const ghJson = (...a) => JSON.parse(gh(...a) || 'null');

const LABELS = { epic: ['gigr-performance', 'perf-epic'], page: ['gigr-performance', 'perf-page'], bug: ['gigr-performance', 'perf-bug', 'bug'] };

function findOpen(title) {
  const list = ghJson('issue', 'list', '-R', REPO, '--state', 'open', '--search', `in:title "${title.replace(/"/g, '')}"`, '--json', 'number,title,url,id', '--limit', '50');
  return list.find((i) => i.title === title) || null;
}

function fields() {
  const f = ghJson('project', 'field-list', PROJECT, '--owner', OWNER, '--format', 'json', '--limit', '50').fields;
  const by = Object.fromEntries(f.map((x) => [x.name, x]));
  const projectId = ghJson('project', 'view', PROJECT, '--owner', OWNER, '--format', 'json').id;
  return { by, projectId };
}

function setField(projectId, itemId, field, value) {
  if (!field || value == null) return;
  if (field.options) {
    const opt = field.options.find((o) => o.name.toLowerCase() === String(value).toLowerCase());
    if (!opt) { console.error(`no option "${value}" in field ${field.name}`); return; }
    gh('project', 'item-edit', '--project-id', projectId, '--id', itemId, '--field-id', field.id, '--single-select-option-id', opt.id);
  } else {
    gh('project', 'item-edit', '--project-id', projectId, '--id', itemId, '--field-id', field.id, '--text', String(value));
  }
}

function addToBoard(url, meta) {
  const item = ghJson('project', 'item-add', PROJECT, '--owner', OWNER, '--url', url, '--format', 'json');
  const { by, projectId } = fields();
  setField(projectId, item.id, by.Section, SECTION);
  setField(projectId, item.id, by.Status, meta.status || 'Todo');
  setField(projectId, item.id, by.Measure, meta.measure);
  setField(projectId, item.id, by.Severity, meta.severity);
  setField(projectId, item.id, by.Page, meta.page);
  setField(projectId, item.id, by.Run, meta.run);
  // Owner / request / return workflow (see the gigr-agent-board skill)
  setField(projectId, item.id, by.Owner, meta.owner);
  setField(projectId, item.id, by['Requested by'], meta.requestedBy);
  setField(projectId, item.id, by['Requested for'], meta.requestedFor);
}

const ROLE = { gigi: 'Gigi (owner)', owner: 'Gigi (owner)', performance: 'Performance Agent', builder: 'Builder', reviewer: 'Reviewer', tester: 'Tester', analyst: 'Analyst' };
const PERF = 'Performance Agent';

// The Performance Agent may only file under a parent it owns and is working on.
function ownsParent(n) {
  const q = `query{repository(owner:"${OWNER}",name:"Gigr_Agent_System"){issue(number:${n}){projectItems(first:10){nodes{project{number} fieldValues(first:30){nodes{... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2FieldCommon{name}}}}}}}}}}`;
  const node = ghJson('api', 'graphql', '-f', `query=${q}`).data.repository.issue?.projectItems.nodes.find((x) => String(x.project.number) === PROJECT);
  const v = Object.fromEntries((node?.fieldValues.nodes || []).filter((x) => x.field).map((x) => [x.field.name, x.name]));
  return v.Owner === PERF && ['Assigned', 'In Progress'].includes(v.Status);
}

function linkSubIssue(parent, childNumber) {
  const childId = ghJson('api', `repos/${REPO}/issues/${childNumber}`).id;
  try {
    gh('api', '-X', 'POST', `repos/${REPO}/issues/${parent}/sub_issues`, '-F', `sub_issue_id=${childId}`);
  } catch (e) {
    if (!/already|exists/i.test(String(e.stderr))) {
      // Sub-issues unavailable: fall back to a task-list line in the parent so the tree is still visible.
      gh('issue', 'comment', String(parent), '-R', REPO, '--body', `- [ ] #${childNumber}`);
    }
  }
}

if (cmd === 'comment') {
  gh('issue', 'comment', String(args.issue), '-R', REPO, '--body-file', args['body-file']);
  console.log(JSON.stringify({ number: Number(args.issue), commented: true }));
  process.exit(0);
}
if (!LABELS[cmd]) { console.error('usage: tickets.mjs epic|page|bug|comment ...'); process.exit(2); }
if (!args.title || !args['body-file']) { console.error('--title and --body-file are required'); process.exit(2); }
if (cmd !== 'epic' && !args.parent) { console.error('--parent <issue#> is required for page and bug'); process.exit(2); }
if (cmd !== 'epic' && !ownsParent(args.parent)) { console.error(`#${args.parent} is not owned by the Performance Agent (Assigned/In Progress). Request it with gigr-agent-board first.`); process.exit(3); }
const requestedBy = ROLE[String(args['requested-by'] || 'gigi').toLowerCase()] || args['requested-by'];

const labels = [...LABELS[cmd], ...(args.severity ? [`sev:${String(args.severity).toLowerCase()}`] : [])];
let issue = findOpen(args.title);
let created = false;
if (issue) {
  gh('issue', 'comment', String(issue.number), '-R', REPO, '--body-file', args['body-file']);
  gh('issue', 'edit', String(issue.number), '-R', REPO, '--add-label', labels.join(','));
} else {
  const url = gh('issue', 'create', '-R', REPO, '--title', args.title, '--body-file', args['body-file'], '--label', labels.join(','), '--assignee', OWNER);
  issue = { number: Number(url.split('/').pop()), url };
  created = true;
}
// epic/page = the Performance Agent's own assigned work; bug = a finding for Gigi's backlog that a Builder can request
const flow = cmd === 'bug'
  ? { owner: ROLE.gigi, status: 'Todo', requestedBy: null, requestedFor: null }
  : { owner: PERF, status: args.status || 'In Progress', requestedBy, requestedFor: PERF };
addToBoard(issue.url, { measure: args.measure || (cmd === 'epic' ? 'Overall' : null), severity: args.severity, page: args.page, run: args.run, ...flow });
if (cmd !== 'epic' && created) linkSubIssue(args.parent, issue.number);
// write the Owner / Requested by / Requested for / Returns to block into the description
try { execFileSync('node', [fileURLToPath(new URL('../../gigr-agent-board/board.mjs', import.meta.url)), 'sync', '--issue', String(issue.number)], { stdio: 'ignore' }); }
catch { console.error('note: gigr-agent-board not found next to gigr-performance; description block not written'); }
console.log(JSON.stringify({ number: issue.number, url: issue.url, created }));
