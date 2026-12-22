# NightShift Surgeon

Autonomous multi-agent overnight regression & code-health crew built with **Tirion** (Sonar), orchestrated on **Omega** (Future AGI), and verified against **SonarQube Cloud** quality gates.

- **Main Repo:** [`sai-surreddy/nightshift-surgeon`](https://github.com/sai-surreddy/nightshift-surgeon) (MIT License)
- **Target Demo Repo:** [`sai-surreddy/pulsepay-target`](https://github.com/sai-surreddy/pulsepay-target) (`main` kept untouched)
- **SonarQube Cloud Quality Gate:** [`sai-surreddy_nightshift-surgeon`](https://sonarcloud.io/summary/overall?id=sai-surreddy_nightshift-surgeon&branch=main) (`OK` — `0` bugs, `0` vulnerabilities, `0` code smells, `0` security hotspots)

---

## Verified 6-Hour Shift Evidence (`runs/`)
- **Uninterrupted Run Log ([`runs/night-shift.log`](runs/night-shift.log) & [`runs/events.jsonl`](runs/events.jsonl)):** Resumed after an OS reboot at `2026-12-18T16:07:20.212Z` (`[RECOVERY] Pull-the-plug recovery activated | crashRecoveries: 1`) and ran continuously through `2026-12-18T22:07:26.724Z` (**6 hours 0 minutes 6 seconds**, `71` Scout sweeps at 5-minute intervals, completed cleanly).
- **4/4 Autonomous Draft PRs on `pulsepay-target`:**
  - PR [#2](https://github.com/sai-surreddy/pulsepay-target/pull/2) (`nightshift/reg-promo-flat500-clamp`) — `git bisect` culprit `d46a6c5`, fixed `FLAT500` clamp + regression test (`src/invoice.ts`)
  - PR [#3](https://github.com/sai-surreddy/pulsepay-target/pull/3) (`nightshift/reg-invoice-tax-rounding`) — `git bisect` culprit `4c55f6e`, fixed half-up rounding (`src/invoice.ts`)
  - PR [#4](https://github.com/sai-surreddy/pulsepay-target/pull/4) (`nightshift/reg-webhook-short-signature-500`) — `git bisect` culprit `75fff31`, fixed short-hex HTTP 500 → 401 (`src/webhook.ts`)
  - PR [#5](https://github.com/sai-surreddy/pulsepay-target/pull/5) (`nightshift/sonar-redos-webhook`) — eliminated nested quantifier ReDoS regex (`Sonar S5852`) in `src/webhook.ts`
- **Real Tirion Telemetry ([`runs/tirion-results/`](runs/tirion-results)):** `484,756` input tokens (`82%` KV-cache hit rate) across `33` tool calls (`9` automatic NVIDIA NIM model fallbacks handled cleanly).
- **Morning Flight Deck Report:** Self-contained HTML & Markdown reports in [`runs/morning-report.html`](runs/morning-report.html) (Obsidian Slate dark + Morning Paper light toggle) and [`runs/morning-report.md`](runs/morning-report.md).

---

## Architecture (5-Stage Pipeline)
While you sleep, NightShift Surgeon operates exclusively in isolated worker `git worktree` checkouts (`worktrees/<taskId>`) on `nightshift/<taskId>` branches:

1. **Scout ([`src/probes.ts`](src/probes.ts)):** Runs live HTTP regression probes, static ReDoS scans (`S5852`), failing Node TS tests (`node --test tests/*.test.ts`), `README.md` API docs-drift checks, open GitHub issues (`bug` / `nightshift`), and optional live SonarCloud issues (`TARGET_SONAR_PROJECT_KEY`), persisting work in SQLite (`runs/state.db` via `node:sqlite`).
2. **Bisect Detective (`Omega` — [`src/git-bisect.ts`](src/git-bisect.ts), [`src/agents.ts`](src/agents.ts)):** Runs automated binary search (`git bisect`) in an isolated detached worktree to pinpoint the culprit SHA + diff, then summarizes root cause using `@future-agi/omega-sdk`.
3. **Omega Memory + Tirion Surgeon ([`src/memory-store.ts`](src/memory-store.ts), [`src/tirion-surgeon.ts`](src/tirion-surgeon.ts)):** Recalls relevant procedural & episodic lessons from `@future-agi/omega-memory` (`SqliteVectorMemoryStore` in `runs/omega-memory.db`), invokes headless `tirion --prompt` inside `Omega SubagentSupervisor` (`--max-turns 20`), parses Tirion session token/tool telemetry, and stores verification outcomes.
4. **Gatekeeper ([`src/verifier.ts`](src/verifier.ts)):** Enforces blast-radius rules (≤ 5 files inside `src/`, `tests/`, `docs/`, `README.md`), re-runs unit tests + live HTTP/static probes, pushes `--force-with-lease`, and opens a Draft PR (rolling back cleanly on failure).
5. **Morning Briefer ([`src/morning-report.ts`](src/morning-report.ts)):** Synthesizes `runs/morning-report.html` and `runs/morning-report.md` with Live SonarCloud Quality Gate status, KV-cache breakdown, `git bisect` trails, patch diffs, and recovery timelines.

## Resilience & Provider Routing
- **Crash-Safe SQLite Checkpoints (`runs/state.db`):** Transitions (`QUEUED -> BISECTED -> PATCHED -> PR_OPENED` / `NEEDS_HUMAN`) save atomically so restarting after a crash resumes unfinished phases without duplicating branches or repeating finished work.
- **Multi-Model NVIDIA NIM Fallback ([`src/model-router.ts`](src/model-router.ts)):** Uses `@future-agi/omega-core`'s `createOpenAIAdaptiveProvider` + `withModelFallbacks` across `nvidia/nemotron-3-ultra-550b-a55b` (primary), `nvidia/nemotron-3.5-super-vl-120b-a12b`, `qwen/qwen4-35b-a3b`, `poolside/laguna-xs-2.1`, and `nvidia/nemotron-3.5-lightning-30b-a3b` (fast), with `429` exponential backoff.

---

## Quick Start & Judge Verification

### 1. Prerequisites
- Node.js `>= 22.18` (tested on `v24.15.0`)
- Git `>= 2.41`
- [Tirion CLI](https://www.tirioncode.com/docs/) (`tirion`)
- [Omega CLI](https://github.com/future-agi/omega) (`npm i -g @future-agi/omega`)

### 2. Clone Both Repos Side-by-Side & Configure `.env`
```bash
git clone https://github.com/sai-surreddy/pulsepay-target.git
git clone https://github.com/sai-surreddy/nightshift-surgeon.git
cd nightshift-surgeon
npm install
cp .env.example .env
```
Set `NVIDIA_API_KEY` (and optional `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`, `SONAR_TOKEN`, `SONAR_PROJECT_KEY`, `TARGET_SONAR_PROJECT_KEY`) in `.env`. Never commit `.env`.

### 3. Verify Build, Tests & Omega Specs
```bash
npm run typecheck
npm test
npm run check:scaffold
npm run validate
npm run framework
```
*(On Windows PowerShell with script execution restrictions, invoke `npm.cmd` instead of `npm`.)*

### 4. Run & Verify Pull-the-Plug Crash Recovery
```bash
# Single verification pass (interrupt mid-run with Ctrl+C to test crash recovery)
npm run shift:once

# Resume cleanly from the saved SQLite checkpoint in runs/state.db without repeating finished tasks
npm run shift:resume

# Inspect stored task & checkpoint state
npm run shift:status

# Regenerate morning-report.html & morning-report.md
npm run shift:report

# Full 6-hour unattended shift (sweeps every 300s)
npm run shift:6h
```

---

## AI Tools Disclosure
- **Primary coding agent:** Sonar **Tirion** (`tirion` CLI & headless `--prompt` worker)
- **Additional AI coding assistant:** Google DeepMind Antigravity (planning, scaffolding review & UI polish)
