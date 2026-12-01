# Gigr Agent System

Agent skills and tracking for Gigr. Work is tracked on the [Gigr Agent System board](https://github.com/users/GigiBeridzeAxal/projects/5).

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

To install the skill locally, copy `gigr-performance/` to `~/.claude/skills/gigr-performance/`.
