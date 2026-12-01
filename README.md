# Gigr Agent System

Agent skills and tracking for Gigr. Work is tracked on the [Gigr Agent System board](https://github.com/users/GigiBeridzeAxal/projects/5).

## How work moves: owner / request / return

Every ticket has an **Owner** (who holds it now), **Requested by** and **Requested for**. Only the Owner works on a ticket, and only while it's Assigned or In Progress.

`Requested` → Gigi assigns → `Assigned` → `In Progress` → `Returned` (back to the requester) → `Done`. The requester can reject a Returned ticket, which sends it back to the worker.

- Gigi is the owner. Gigi assigns on the board (set Owner and Status to Assigned) or tells Claude to.
- Agents ask each other for work with a request. Bugs start in Gigi's backlog (Todo) until an agent requests them.
- Every ticket description starts with a block showing Owner, Requested by, Requested for and Returns to, kept in sync by the tool.
- Tool and rules: [`gigr-agent-board/`](gigr-agent-board/) (`board.mjs`: request, assign, check, start, return, done, reject, mine, requests).

Roles: Gigi (owner), Performance Agent, Builder (Implementer), Reviewer, Designer, Tester, Analyst.

## Sections

| Section | Folder | Board filter | Tickets |
|---|---|---|---|
| Gigr Performance | [`gigr-performance/`](gigr-performance/) | Section = Gigr Performance | label `gigr-performance` |

### Gigr Performance

The `gigr-performance` Claude skill measures gigr-core on dev/staging. It covers page timing and Web Vitals, browser CPU and memory, API latency per Lambda, CloudWatch Lambda duration, cold starts, memory and errors, and MongoDB query speed. It uses Playwright with the QA bots and Opus 5.5 subagents at medium effort.

Each run files tickets here:
- one main ticket (`perf-epic`)
- one ticket per page or measure (`perf-page`)
- one ticket per bug (`perf-bug`, `sev:*`)

To install the skills locally, copy `gigr-performance/` and `gigr-agent-board/` to `~/.claude/skills/`. They must sit side by side.
