# NightShift Surgeon

Autonomous 4-agent overnight regression & code-health crew built with **Tirion** (Sonar), orchestrated on **Omega** (Future AGI), and verified against **SonarQube** quality gates.

## What It Does
While you sleep, NightShift Surgeon runs unattended against a target service (`../pulsepay-target`) without touching `main`:
1. **Scout** — Boots the target API server, runs live HTTP regression probes + static SonarQube security/quality scans, and queues issues in a crash-safe SQLite ledger (`runs/state.db` via `node:sqlite`).
2. **Bisect Detective (`Omega`)** — Runs automated binary search (`git bisect`) across commit history in an isolated worktree to pinpoint the exact culprit commit & diff, then summarizes root cause.
3. **Code Surgeon (`Tirion` via Omega `SubagentSupervisor`)** — Checks out an isolated branch (`nightshift/<task-id>`) in a dedicated `git worktree` and invokes `tirion --prompt` headlessly with the culprit diff and SonarQube constraints to add a regression test and patch the bug.
4. **Gatekeeper** — Re-runs unit tests, re-boots the target server to verify the live HTTP endpoint passes, validates static/SonarQube quality rules and blast-radius limits, commits on `nightshift/<task-id>`, and stages a Draft PR.
5. **Morning Briefer (`06:30 AM Flight Deck`)** — Generates `runs/morning-report.html` and `runs/morning-report.md` with Before → After health metrics, `git bisect` trails, patch diffs, model fallback telemetry, and pull-the-plug recovery logs.

## Resilience & Pull-the-Plug Recovery
- **Crash-Safe SQLite Checkpoints (`runs/state.db`):** Every task phase (`QUEUED → BISECTED → PATCHED → PR_OPENED`) and worktree path is persisted immediately. Killing the process mid-run and restarting (`npm run shift:resume` or `npm run shift:6h`) resumes the interrupted shift and task cleanly without duplicating branches.
- **Multi-Model NVIDIA NIM Fallback:** Uses `@future-agi/omega-core`'s `createOpenAIAdaptiveProvider` + `withModelFallbacks` across `qwen/qwen4-35b-a3b`, `nvidia/nemotron-3-ultra-550b-a55b`, `nvidia/nemotron-3.5-super-vl-120b-a12b`, `poolside/laguna-xs-2.1`, and `nvidia/nemotron-3.5-lightning-30b-a3b`, with `429` exponential backoff.

## Quick Start

### 1. Prerequisites
- Node.js `>= 22.18` (tested on `v24.15.0`)
- Git `>= 2.41`
- [Tirion CLI](https://www.tirioncode.com/docs/) (`tirion`)
- [Omega CLI](https://github.com/future-agi/omega) (`npm i -g @future-agi/omega`)

### 2. Configure Environment
Copy `.env.example` to `.env` (never commit `.env`) and set `NVIDIA_API_KEY`:
```bash
cp .env.example .env
```

### 3. Install & Verify
```bash
npm install
npm run typecheck
npm test
npm run validate
```

### 4. Run NightShift
```bash
# Single-cycle verification run
npm run shift:once

# Full 6-hour unattended overnight shift
npm run shift:6h

# Pull-the-plug resume after interruption
npm run shift:resume
```

Outputs are written to `runs/night-shift.log`, `runs/events.jsonl`, `runs/morning-report.html`, and `runs/morning-report.md`. Omega-supervised Tirion subagent sessions are recorded in `.omega/subagent-sessions.json` (`omega subagent list`).

## AI Tools Disclosure
- **Primary coding agent:** Sonar **Tirion** (`tirion` CLI & headless `--prompt` worker)
- **Helper AI assistant:** Google DeepMind Antigravity (architecture planning & scaffolding review)
