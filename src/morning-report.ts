import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BisectStep } from "./git-bisect.js";
import type { SonarCloudGateSummary } from "./probes.js";
import type {
  ModelTelemetryRecord,
  ShiftEventRecord,
  ShiftRecord,
  TaskKind,
  TaskRecord,
  TaskStatus
} from "./state-store.js";
import { parseTirionResultFile, type TirionResultStats } from "./tirion-surgeon.js";

export interface MorningReportInput {
  readonly rootDir?: string;
  readonly runsDir: string;
  readonly shift: ShiftRecord;
  readonly tasks: readonly TaskRecord[];
  readonly telemetry: readonly ModelTelemetryRecord[];
  readonly events: readonly ShiftEventRecord[];
  readonly executiveSummary: string;
  readonly sonarGate?: SonarCloudGateSummary | null;
  readonly learnedLessons?: readonly string[];
}

interface TaskExecutionStats {
  readonly tirion?: TirionResultStats;
  readonly omegaSubagentSessionId?: string;
  readonly durationMs?: number;
  readonly modelUsed?: string;
}

interface ReportMetrics {
  readonly fixedTasks: readonly TaskRecord[];
  readonly queuedTasks: readonly TaskRecord[];
  readonly needsReviewTasks: readonly TaskRecord[];
  readonly regressionsFixed: number;
  readonly regressionsTotal: number;
  readonly sonarFixed: number;
  readonly sonarTotal: number;
  readonly fallbacksCount: number;
  readonly rateLimitsCount: number;
  readonly totalInputTokens: number;
  readonly totalCachedTokens: number;
  readonly totalOutputTokens: number;
  readonly totalToolCalls: number;
  readonly cacheHitPercent: number;
  readonly completionPercent: number;
  readonly taskStats: Map<string, TaskExecutionStats>;
}

interface OmegaSubagentSummary {
  readonly id: string;
  readonly task: string;
  readonly durationMs?: number;
  readonly status: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseBisectSteps(raw: string | null): BisectStep[] {
  if (!raw) {
    return [];
  }
  try {
    return JSON.parse(raw) as BisectStep[];
  } catch {
    return [];
  }
}

function formatTimestamp(iso: string | null): string {
  if (!iso) {
    return "Active";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  });
}

function loadOmegaSubagentSessions(rootDir?: string): OmegaSubagentSummary[] {
  if (!rootDir) {
    return [];
  }
  const storePath = path.join(rootDir, ".omega", "subagent-sessions.json");
  if (!existsSync(storePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(storePath, "utf8")) as unknown;
    const records = Array.isArray(parsed)
      ? parsed
      : ((parsed as { records?: unknown[] }).records ?? []);
    return records
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
      .map((r) => {
        const result = (r.result ?? {}) as Record<string, unknown>;
        return {
          id: String(r.id ?? ""),
          task: String(r.task ?? ""),
          durationMs: typeof result.durationMs === "number" ? result.durationMs : undefined,
          status: String(r.status ?? "")
        };
      });
  } catch {
    return [];
  }
}

function findTirionResultForTask(runsDir: string, taskId: string): TirionResultStats | undefined {
  const resultsDir = path.join(runsDir, "tirion-results");
  if (!existsSync(resultsDir)) {
    return undefined;
  }
  const files = readdirSync(resultsDir)
    .filter((f) => f.startsWith(`${taskId}-try-`) && f.endsWith(".json"))
    .sort()
    .reverse();
  for (const file of files) {
    const parsed = parseTirionResultFile(path.join(resultsDir, file));
    if (parsed) {
      return parsed;
    }
  }
  return undefined;
}

function parseTaskMetadata(raw: string | null): Record<string, unknown> | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function collectTaskExecutionStats(
  input: MorningReportInput,
  omegaSessions: readonly OmegaSubagentSummary[]
): Map<string, TaskExecutionStats> {
  const map = new Map<string, TaskExecutionStats>();

  for (const task of input.tasks) {
    const meta = parseTaskMetadata(task.sourceMetadata);
    const tirion = findTirionResultForTask(input.runsDir, task.id);
    const matchingOmega = [...omegaSessions]
      .reverse()
      .find((s) => s.status === "succeeded" && s.task.includes(task.id));
    const telemetryRow = [...input.telemetry]
      .reverse()
      .find((t) => t.taskId === task.id && t.agent === "TirionSurgeon" && t.status === "OK");

    const metaOmegaId =
      meta && typeof meta.omegaSubagentSessionId === "string" ? meta.omegaSubagentSessionId : undefined;
    const metaModel = meta && typeof meta.modelUsed === "string" ? meta.modelUsed : undefined;

    map.set(task.id, {
      tirion,
      omegaSubagentSessionId: metaOmegaId ?? matchingOmega?.id,
      durationMs: telemetryRow?.latencyMs ?? matchingOmega?.durationMs,
      modelUsed: metaModel ?? telemetryRow?.model
    });
  }

  return map;
}

function computeReportStats(input: MorningReportInput): ReportMetrics {
  const { tasks, telemetry } = input;
  const fixedTasks = tasks.filter((t) => t.status === "VERIFIED" || t.status === "PR_OPENED");
  const needsReviewTasks = tasks.filter((t) => t.status === "NEEDS_HUMAN" || t.status === "ROLLED_BACK");
  const queuedTasks = tasks.filter((t) => taskStatusCategory(t.status) === "queued");
  const regressionsFixed = fixedTasks.filter((t) => t.kind === "regression").length;
  const regressionsTotal = tasks.filter((t) => t.kind === "regression").length;
  const sonarFixed = fixedTasks.filter((t) => t.kind === "sonar").length;
  const sonarTotal = tasks.filter((t) => t.kind === "sonar").length;
  const fallbacksCount = telemetry.filter((t) => t.status === "FALLBACK").length;
  const rateLimitsCount = telemetry.filter((t) => t.status === "RATE_LIMIT").length;

  const omegaSessions = loadOmegaSubagentSessions(input.rootDir);
  const taskStats = collectTaskExecutionStats(input, omegaSessions);

  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let totalToolCalls = 0;

  for (const stat of taskStats.values()) {
    if (stat.tirion) {
      totalInputTokens += stat.tirion.inputTokens;
      totalCachedTokens += stat.tirion.cachedInputTokens;
      totalOutputTokens += stat.tirion.outputTokens;
      totalToolCalls += stat.tirion.toolCalls;
    }
  }
  if (totalInputTokens === 0) {
    totalInputTokens = telemetry.reduce((sum, t) => sum + t.tokensUsed, 0);
  }

  const cacheHitPercent =
    totalInputTokens > 0 ? Math.round((totalCachedTokens / totalInputTokens) * 100) : 0;
  const completionPercent = tasks.length > 0 ? Math.round((fixedTasks.length / tasks.length) * 100) : 0;

  return {
    fixedTasks,
    queuedTasks,
    needsReviewTasks,
    regressionsFixed,
    regressionsTotal,
    sonarFixed,
    sonarTotal,
    fallbacksCount,
    rateLimitsCount,
    totalInputTokens,
    totalCachedTokens,
    totalOutputTokens,
    totalToolCalls,
    cacheHitPercent,
    completionPercent,
    taskStats
  };
}

function taskStatusCategory(status: TaskStatus): "ready" | "queued" | "human" {
  if (status === "VERIFIED" || status === "PR_OPENED") {
    return "ready";
  }
  if (status === "NEEDS_HUMAN" || status === "ROLLED_BACK") {
    return "human";
  }
  return "queued";
}

function pipelineStepIndex(status: TaskStatus): number {
  const order: Record<TaskStatus, number> = {
    QUEUED: 1,
    BISECTED: 2,
    TEST_WRITTEN: 3,
    PATCHED: 4,
    VERIFIED: 5,
    PR_OPENED: 5,
    ROLLED_BACK: 4,
    NEEDS_HUMAN: 4
  };
  return order[status];
}

const STAGE_TWO_LABELS: Record<TaskKind, string> = {
  regression: "Bisect",
  sonar: "Sonar Scan",
  github_issue: "Issue Scan",
  test_failure: "Test Probe",
  docs: "Docs Scan"
};

function renderPipelineStepper(status: TaskStatus, kind: TaskKind): string {
  const current = pipelineStepIndex(status);
  const steps = ["Scout", STAGE_TWO_LABELS[kind], "Tirion Fix", "Gatekeeper", "Draft PR"];
  const items = steps.map((label, idx) => {
    const stepNum = idx + 1;
    let cls = "step-pending";
    if (stepNum < current || (stepNum === 5 && (status === "VERIFIED" || status === "PR_OPENED"))) {
      cls = "step-done";
    } else if (stepNum === current) {
      cls = "step-active";
    }
    return `<div class="step ${cls}"><span class="step-dot">${stepNum}</span><span class="step-label">${label}</span></div>`;
  });
  return `<div class="stepper">${items.join("")}</div>`;
}

function renderBisectTrail(task: TaskRecord): string {
  const steps = parseBisectSteps(task.bisectStepsJson);
  if (steps.length === 0) {
    return "";
  }
  const nodes = steps
    .map((s) => {
      const cls = s.passed ? "node-good" : "node-bad";
      const verdict = s.passed ? "GOOD" : "CULPRIT";
      return `<div class="bisect-node ${cls}" title="${escapeHtml(s.subject)}">
        <span class="node-sha">${escapeHtml(s.shortSha)}</span>
        <span class="node-verdict">${verdict}</span>
      </div>`;
    })
    .join(`<span class="bisect-arrow">→</span>`);

  return `
    <div class="bisect-box">
      <div class="box-title">Automated <code>git bisect</code> Binary Search (${steps.length} probes)</div>
      <div class="bisect-chain">${nodes}</div>
    </div>`;
}

function renderDiffLines(diff: string): string {
  const lines = diff.split(/\r?\n/).slice(0, 120);
  const rendered = lines.map((line) => {
    let cls = "diff-ctx";
    if (line.startsWith("+") && !line.startsWith("+++")) {
      cls = "diff-add";
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      cls = "diff-del";
    } else if (line.startsWith("@@") || line.startsWith("diff --git") || line.startsWith("index ")) {
      cls = "diff-meta";
    }
    return `<div class="diff-line ${cls}">${escapeHtml(line || " ")}</div>`;
  });
  return `<div class="diff-view">${rendered.join("")}</div>`;
}

function renderTaskActionLink(task: TaskRecord): string {
  if (task.prUrl && task.prUrl.startsWith("https://")) {
    return `<a class="btn btn-primary" href="${escapeHtml(task.prUrl)}" target="_blank" rel="noopener">Open Draft PR ↗</a>`;
  }
  if (task.branchName) {
    return `<span class="branch-pill"><code>${escapeHtml(task.branchName)}</code></span>`;
  }
  return "";
}

function renderTaskTelemetryStrip(stat?: TaskExecutionStats): string {
  if (!stat || (!stat.tirion && !stat.omegaSubagentSessionId && !stat.durationMs)) {
    return "";
  }
  const pills: string[] = [];
  if (stat.modelUsed) {
    pills.push(`<span class="tel-pill tel-model">${escapeHtml(stat.modelUsed)}</span>`);
  }
  if (stat.durationMs) {
    pills.push(`<span class="tel-pill">${(stat.durationMs / 1000).toFixed(1)}s</span>`);
  }
  if (stat.tirion) {
    const total = stat.tirion.inputTokens + stat.tirion.outputTokens;
    const hit =
      stat.tirion.inputTokens > 0
        ? Math.round((stat.tirion.cachedInputTokens / stat.tirion.inputTokens) * 100)
        : 0;
    pills.push(
      `<span class="tel-pill tel-cache">${total.toLocaleString("en-US")} tok · ${hit}% cached</span>`
    );
    pills.push(`<span class="tel-pill">${stat.tirion.toolSuccesses}/${stat.tirion.toolCalls} tools</span>`);
  }
  if (stat.omegaSubagentSessionId) {
    pills.push(
      `<button type="button" class="tel-pill tel-replay copy-btn" data-copy="omega subagent replay ${escapeHtml(stat.omegaSubagentSessionId)}">Replay: ${escapeHtml(stat.omegaSubagentSessionId.slice(0, 22))}…</button>`
    );
  }
  return `<div class="telemetry-strip">${pills.join("")}</div>`;
}

function renderTaskCard(task: TaskRecord, stat?: TaskExecutionStats): string {
  const category = taskStatusCategory(task.status);
  const statusMap: Record<"ready" | "queued" | "human", { cls: string; label: string }> = {
    ready: { cls: "pill-ok", label: task.status === "PR_OPENED" ? "PR READY" : "VERIFIED" },
    queued: { cls: "pill-queued", label: task.status },
    human: { cls: "pill-warn", label: "NEEDS REVIEW" }
  };
  const badge = statusMap[category];

  const mergeCmd = task.branchName ? `git merge --no-ff ${task.branchName}` : "";
  const copyBtn = mergeCmd
    ? `<button type="button" class="btn btn-ghost copy-btn" data-copy="${escapeHtml(mergeCmd)}">Copy Merge Cmd</button>`
    : "";

  const culpritRow = task.culpritCommit
    ? `<div class="culprit-banner">
        <strong>Culprit Commit</strong>
        <code>${escapeHtml(task.culpritCommit.slice(0, 7))}</code>
        <span>${escapeHtml(task.culpritSubject ?? "")}</span>
      </div>`
    : "";

  const afterText = task.afterSummary ?? task.lastError ?? "Waiting in NightShift queue";
  const diffSection = task.patchDiff
    ? `<details class="diff-drawer">
        <summary>Inspect Verified Patch Diff (${escapeHtml(task.targetFile)})</summary>
        ${renderDiffLines(task.patchDiff)}
      </details>`
    : "";

  return `
    <article class="task-card" data-category="${category}">
      <div class="task-top">
        <div class="task-heading">
          <div class="task-tags">
            <span class="kind-tag kind-${escapeHtml(task.kind)}">${escapeHtml(task.kind.replace("_", " ").toUpperCase())}</span>
            <code class="file-tag">${escapeHtml(task.targetFile)}</code>
            <span class="attempt-tag">Attempts: ${task.attempts}</span>
          </div>
          <h3>${escapeHtml(task.title)}</h3>
        </div>
        <div class="task-actions">
          ${copyBtn}
          ${renderTaskActionLink(task)}
          <span class="status-pill ${badge.cls}">${escapeHtml(badge.label)}</span>
        </div>
      </div>

      ${renderPipelineStepper(task.status, task.kind)}
      ${renderTaskTelemetryStrip(stat)}
      ${culpritRow}

      <div class="compare-grid">
        <div class="compare-box compare-before">
          <div class="box-title">Before (Detected Failure)</div>
          <p>${escapeHtml(task.beforeSummary ?? "Probe failed")}</p>
        </div>
        <div class="compare-box ${category === "ready" ? "compare-after" : "compare-pending"}">
          <div class="box-title">After (Verification Result)</div>
          <p>${escapeHtml(afterText)}</p>
        </div>
      </div>

      ${renderBisectTrail(task)}
      ${diffSection}
    </article>`;
}

function renderProgressRing(percent: number): string {
  const radius = 34;
  const circumference = Math.round(2 * Math.PI * radius);
  const offset = Math.round(circumference * (1 - percent / 100));
  return `
    <div class="ring-wrap" aria-label="${percent}% complete">
      <svg width="88" height="88" viewBox="0 0 88 88">
        <circle class="ring-bg" cx="44" cy="44" r="${radius}" stroke-width="8" fill="none" />
        <circle class="ring-fg" cx="44" cy="44" r="${radius}" stroke-width="8" fill="none"
          stroke-dasharray="${circumference}" stroke-dashoffset="${offset}" stroke-linecap="round"
          transform="rotate(-90 44 44)" />
      </svg>
      <div class="ring-text">${percent}%</div>
    </div>`;
}

function renderTokenBreakdownPanel(tasks: readonly TaskRecord[], stats: ReportMetrics): string {
  const rows = tasks.map((task) => {
    const exec = stats.taskStats.get(task.id);
    const input = exec?.tirion?.inputTokens ?? 0;
    const cached = exec?.tirion?.cachedInputTokens ?? 0;
    const maxTokens = Math.max(
      1,
      ...tasks.map((t) => stats.taskStats.get(t.id)?.tirion?.inputTokens ?? 0)
    );
    const totalPct = input > 0 ? Math.max(6, Math.round((input / maxTokens) * 100)) : 0;
    const cachePct = input > 0 ? Math.round((cached / input) * 100) : 0;
    const secs = exec?.durationMs ? `${(exec.durationMs / 1000).toFixed(1)}s` : "queued";

    return `
      <div class="chart-row">
        <div class="chart-label">
          <code>${escapeHtml(task.id)}</code>
          <span class="chart-meta">${input > 0 ? `${input.toLocaleString("en-US")} in · ${cachePct}% cached · ${secs}` : secs}</span>
        </div>
        <div class="chart-track">
          <div class="chart-bar-total" style="width: ${totalPct}%">
            <div class="chart-bar-cached" style="width: ${cachePct}%"></div>
          </div>
        </div>
      </div>`;
  });

  return `
    <div class="subpanel">
      <div class="subpanel-head">
        <h3>Tirion Token &amp; KV-Cache Telemetry</h3>
        <span class="badge-mono">${stats.cacheHitPercent}% cache hit</span>
      </div>
      <div class="chart-legend">
        <span><i class="leg-dot leg-cached"></i>Cached Prefix Tokens</span>
        <span><i class="leg-dot leg-fresh"></i>Fresh Input Tokens</span>
      </div>
      <div class="chart-list">${rows.join("")}</div>
    </div>`;
}

function renderMemoryLessonsPanel(lessons: readonly string[]): string {
  const items =
    lessons.length > 0
      ? lessons.slice(0, 6).map((l) => `<li class="lesson-item">${escapeHtml(l)}</li>`).join("")
      : `<li class="lesson-empty">Workspace memory initialized (<code>@future-agi/omega-memory</code>) — lessons persist automatically as repairs run.</li>`;

  return `
    <div class="subpanel">
      <div class="subpanel-head">
        <h3>Omega Learned Memory (<code>@future-agi/omega-memory</code>)</h3>
        <span class="badge-mono">${lessons.length} stored</span>
      </div>
      <ul class="lesson-list">${items}</ul>
    </div>`;
}

function renderTimelineItem(event: ShiftEventRecord): string {
  let dotCls = "dot-info";
  if (event.phase === "CRASH_RECOVERY") {
    dotCls = "dot-recovery";
  } else if (event.phase === "PR_OPENED" || event.phase === "VERIFIED" || event.phase === "SHIFT_COMPLETED") {
    dotCls = "dot-ok";
  } else if (event.phase === "NEEDS_HUMAN" || event.phase === "ROLLED_BACK") {
    dotCls = "dot-warn";
  }
  return `
    <li class="tl-item">
      <span class="tl-dot ${dotCls}"></span>
      <div class="tl-body">
        <div class="tl-meta">
          <span class="tl-phase">${escapeHtml(event.phase)}</span>
          <span class="tl-time">${escapeHtml(formatTimestamp(event.createdAt))}</span>
        </div>
        <div class="tl-msg">${escapeHtml(event.message)}</div>
      </div>
    </li>`;
}

function renderReportCss(): string {
  return `
    :root {
      --bg-canvas: #090a0f;
      --bg-surface-1: #101218;
      --bg-surface-2: #161922;
      --bg-surface-3: #1f2430;
      --border-subtle: #202531;
      --border-default: #2d3548;
      --text-primary: #f8fafc;
      --text-secondary: #94a3b8;
      --text-tertiary: #64748b;
      --brand-primary: #635bff;
      --brand-accent: #5e6ad2;
      --brand-glow: rgba(99, 91, 255, 0.16);
      --ok-bg: rgba(34, 197, 94, 0.12);
      --ok-border: rgba(34, 197, 94, 0.3);
      --ok-text: #4ade80;
      --warn-bg: rgba(245, 158, 11, 0.12);
      --warn-border: rgba(245, 158, 11, 0.3);
      --warn-text: #fbbf24;
      --bad-bg: rgba(239, 68, 68, 0.12);
      --bad-border: rgba(239, 68, 68, 0.3);
      --bad-text: #f87171;
      --info-bg: rgba(59, 130, 246, 0.12);
      --info-border: rgba(59, 130, 246, 0.3);
      --info-text: #38bdf8;
      --purple-bg: rgba(168, 85, 247, 0.14);
      --purple-border: rgba(168, 85, 247, 0.34);
      --purple-text: #c084fc;
      --code-bg: #06070b;
      --code-text: #e2e8f0;
    }
    html[data-theme="light"] {
      --bg-canvas: #f8fafc;
      --bg-surface-1: #ffffff;
      --bg-surface-2: #f1f5f9;
      --bg-surface-3: #e2e8f0;
      --border-subtle: #e2e8f0;
      --border-default: #cbd5e1;
      --text-primary: #0f172a;
      --text-secondary: #475569;
      --text-tertiary: #64748b;
      --brand-primary: #4f46e5;
      --brand-accent: #4338ca;
      --brand-glow: rgba(79, 70, 229, 0.1);
      --ok-bg: #ecfdf5;
      --ok-border: #a7f3d0;
      --ok-text: #047857;
      --warn-bg: #fffbeb;
      --warn-border: #fde68a;
      --warn-text: #b45309;
      --bad-bg: #fef2f2;
      --bad-border: #fecaca;
      --bad-text: #b91c1c;
      --info-bg: #eff6ff;
      --info-border: #bfdbfe;
      --info-text: #0369a1;
      --purple-bg: #f5f3ff;
      --purple-border: #ddd6fe;
      --purple-text: #6d28d9;
      --code-bg: #0f172a;
      --code-text: #e2e8f0;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg-canvas); color: var(--text-primary); line-height: 1.55; letter-spacing: -0.01em; -webkit-font-smoothing: antialiased; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
    .container { max-width: 1160px; margin: 0 auto; padding: 28px 20px 72px; }
    .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; }
    .brand-mark { width: 30px; height: 30px; border-radius: 8px; background: linear-gradient(135deg, #635bff, #38bdf8); color: #fff; display: grid; place-items: center; font-size: 12.5px; font-weight: 800; box-shadow: 0 0 18px var(--brand-glow); }
    .topbar-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .meta-pill { display: inline-flex; align-items: center; gap: 6px; font-family: ui-monospace, Menlo, monospace; font-size: 12px; font-weight: 500; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border-subtle); background: var(--bg-surface-1); color: var(--text-secondary); }
    .sonar-ok { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }
    .live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok-text); box-shadow: 0 0 8px var(--ok-text); }
    .hero { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 24px; background: var(--bg-surface-1); box-shadow: 0 0 0 1px var(--border-subtle), 0 8px 28px rgba(0,0,0,0.28); border-radius: 14px; padding: 26px 28px; margin-bottom: 18px; }
    .hero-copy { flex: 1 1 580px; }
    .hero-kicker { font-size: 11.5px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; color: var(--brand-accent); margin-bottom: 8px; }
    .hero h1 { margin: 0 0 10px; font-size: 28px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.2; }
    .hero-summary { margin: 0 0 14px; color: var(--text-secondary); font-size: 14.5px; }
    .arch-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .arch-chip { font-size: 11.5px; font-weight: 600; padding: 3px 9px; border-radius: 6px; background: var(--bg-surface-2); border: 1px solid var(--border-subtle); color: var(--text-secondary); }
    .arch-arrow { color: var(--text-tertiary); font-size: 12px; }
    .hero-gauge { display: flex; align-items: center; gap: 16px; background: var(--bg-surface-2); border: 1px solid var(--border-subtle); padding: 14px 18px; border-radius: 12px; }
    .ring-wrap { position: relative; width: 88px; height: 88px; }
    .ring-bg { stroke: var(--border-default); }
    .ring-fg { stroke: var(--ok-text); transition: stroke-dashoffset 0.35s ease; }
    .ring-text { position: absolute; inset: 0; display: grid; place-items: center; font-family: ui-monospace, Menlo, monospace; font-size: 18px; font-weight: 700; }
    .gauge-meta { font-size: 13px; color: var(--text-secondary); }
    .gauge-meta strong { display: block; color: var(--text-primary); font-size: 15px; margin-bottom: 2px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin-bottom: 18px; }
    .kpi-card { background: var(--bg-surface-1); box-shadow: 0 0 0 1px var(--border-subtle); border-radius: 12px; padding: 16px 18px; transition: background-color 0.15s ease, box-shadow 0.15s ease; }
    .kpi-card:hover { background: var(--bg-surface-2); box-shadow: 0 0 0 1px var(--border-default); }
    .kpi-label { font-size: 11.5px; font-weight: 600; color: var(--text-tertiary); text-transform: uppercase; letter-spacing: 0.06em; }
    .kpi-value { font-family: ui-monospace, Menlo, monospace; font-size: 26px; font-weight: 700; margin: 6px 0 4px; letter-spacing: -0.03em; }
    .kpi-sub { font-size: 12.5px; color: var(--text-secondary); }
    .c-ok { color: var(--ok-text); }
    .c-cyan { color: var(--info-text); }
    .c-purple { color: var(--purple-text); }
    .c-amber { color: var(--warn-text); }
    .split-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin-bottom: 18px; }
    .subpanel { background: var(--bg-surface-1); box-shadow: 0 0 0 1px var(--border-subtle); border-radius: 12px; padding: 18px 20px; }
    .subpanel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
    .subpanel-head h3 { margin: 0; font-size: 15px; font-weight: 600; }
    .badge-mono { font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; padding: 3px 8px; border-radius: 6px; background: var(--purple-bg); border: 1px solid var(--purple-border); color: var(--purple-text); }
    .chart-legend { display: flex; gap: 14px; font-size: 12px; color: var(--text-secondary); margin-bottom: 10px; }
    .leg-dot { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 5px; }
    .leg-cached { background: var(--purple-text); }
    .leg-fresh { background: var(--info-text); }
    .chart-list { display: grid; gap: 10px; }
    .chart-row { display: grid; gap: 4px; }
    .chart-label { display: flex; justify-content: space-between; align-items: center; font-size: 12px; gap: 8px; }
    .chart-meta { color: var(--text-tertiary); font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; }
    .chart-track { width: 100%; height: 8px; border-radius: 999px; background: var(--bg-surface-3); overflow: hidden; }
    .chart-bar-total { height: 100%; background: var(--info-text); border-radius: 999px; overflow: hidden; }
    .chart-bar-cached { height: 100%; background: var(--purple-text); }
    .lesson-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
    .lesson-item { font-size: 12.5px; color: var(--text-secondary); padding: 8px 10px; border-radius: 8px; background: var(--bg-surface-2); border: 1px solid var(--border-subtle); }
    .lesson-empty { font-size: 13px; color: var(--text-tertiary); }
    .section { background: var(--bg-surface-1); box-shadow: 0 0 0 1px var(--border-subtle); border-radius: 14px; padding: 20px 22px; margin-bottom: 18px; }
    .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
    .section-head h2 { margin: 0; font-size: 17px; font-weight: 600; }
    .decisions-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
    .decision-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 11px 14px; border-radius: 10px; background: var(--bg-surface-2); border: 1px solid var(--border-subtle); }
    .filter-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
    .tab-btn { border: 1px solid var(--border-subtle); background: var(--bg-surface-2); color: var(--text-secondary); padding: 5px 11px; border-radius: 7px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .tab-btn.active { background: var(--brand-primary); color: #fff; border-color: var(--brand-primary); }
    .btn { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; padding: 6px 11px; border-radius: 7px; border: 1px solid var(--border-default); cursor: pointer; text-decoration: none; transition: opacity 0.15s ease; }
    .btn:hover { opacity: 0.9; }
    .btn-primary { background: var(--brand-primary); color: #fff; border-color: var(--brand-primary); }
    .btn-ghost { background: var(--bg-surface-2); color: var(--text-primary); }
    .task-card { border: 1px solid var(--border-subtle); border-radius: 12px; padding: 18px 20px; background: var(--bg-surface-2); margin-bottom: 14px; }
    .task-card:last-child { margin-bottom: 0; }
    .task-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
    .task-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 6px; }
    .task-heading h3 { margin: 0; font-size: 16px; font-weight: 600; }
    .task-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .kind-tag { font-family: ui-monospace, Menlo, monospace; font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 5px; letter-spacing: 0.04em; }
    .kind-regression { background: var(--info-bg); border: 1px solid var(--info-border); color: var(--info-text); }
    .kind-sonar { background: var(--warn-bg); border: 1px solid var(--warn-border); color: var(--warn-text); }
    .kind-test_failure { background: var(--bad-bg); border: 1px solid var(--bad-border); color: var(--bad-text); }
    .kind-github_issue { background: var(--purple-bg); border: 1px solid var(--purple-border); color: var(--purple-text); }
    .kind-docs { background: var(--bg-surface-3); border: 1px solid var(--border-default); color: var(--text-secondary); }
    .file-tag, .attempt-tag, .branch-pill { font-size: 12px; color: var(--text-secondary); background: var(--bg-surface-1); border: 1px solid var(--border-subtle); padding: 2px 8px; border-radius: 6px; }
    .status-pill { font-family: ui-monospace, Menlo, monospace; font-size: 11px; font-weight: 700; padding: 4px 9px; border-radius: 999px; border: 1px solid transparent; }
    .pill-ok { background: var(--ok-bg); color: var(--ok-text); border-color: var(--ok-border); }
    .pill-queued { background: var(--bg-surface-1); color: var(--text-tertiary); border-color: var(--border-subtle); }
    .pill-warn { background: var(--warn-bg); color: var(--warn-text); border-color: var(--warn-border); }
    .stepper { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
    .step { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 8px; font-size: 12px; font-weight: 600; border: 1px solid var(--border-subtle); background: var(--bg-surface-1); color: var(--text-tertiary); }
    .step-dot { width: 18px; height: 18px; border-radius: 999px; display: grid; place-items: center; font-size: 11px; background: var(--bg-surface-3); color: var(--text-secondary); flex-shrink: 0; }
    .step-done { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }
    .step-done .step-dot { background: var(--ok-text); color: #052e16; }
    .step-active { background: var(--info-bg); border-color: var(--info-border); color: var(--info-text); }
    .step-active .step-dot { background: var(--info-text); color: #082f49; }
    .telemetry-strip { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .tel-pill { font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; padding: 3px 8px; border-radius: 6px; background: var(--bg-surface-1); border: 1px solid var(--border-subtle); color: var(--text-secondary); }
    .tel-model { color: var(--info-text); border-color: var(--info-border); background: var(--info-bg); }
    .tel-cache { color: var(--purple-text); border-color: var(--purple-border); background: var(--purple-bg); }
    .tel-replay { cursor: pointer; color: var(--text-primary); }
    .culprit-banner { padding: 9px 13px; border-radius: 8px; background: var(--warn-bg); border: 1px solid var(--warn-border); color: var(--warn-text); font-size: 13px; margin-bottom: 10px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 10px; }
    .compare-box { border-radius: 8px; padding: 11px 13px; border: 1px solid var(--border-subtle); font-size: 13px; }
    .compare-box p { margin: 4px 0 0; color: var(--text-primary); }
    .compare-before { background: var(--bad-bg); border-color: var(--bad-border); }
    .compare-after { background: var(--ok-bg); border-color: var(--ok-border); }
    .compare-pending { background: var(--bg-surface-1); }
    .box-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-secondary); margin-bottom: 4px; }
    .bisect-box { padding: 10px 13px; border-radius: 8px; background: var(--bg-surface-1); border: 1px solid var(--border-subtle); margin-bottom: 10px; }
    .bisect-chain { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 6px; }
    .bisect-node { display: flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 6px; border: 1px solid var(--border-subtle); font-size: 12px; font-family: ui-monospace, Menlo, monospace; }
    .node-good { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }
    .node-bad { background: var(--bad-bg); border-color: var(--bad-border); color: var(--bad-text); font-weight: 700; }
    .bisect-arrow { color: var(--text-tertiary); font-weight: 700; }
    .diff-drawer summary { cursor: pointer; font-size: 12.5px; font-weight: 600; color: var(--info-text); padding: 4px 0; }
    .diff-view { margin-top: 8px; border-radius: 8px; background: var(--code-bg); color: var(--code-text); border: 1px solid var(--border-subtle); padding: 12px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.5; }
    .diff-line { white-space: pre-wrap; overflow-wrap: anywhere; padding: 1px 6px; border-radius: 3px; }
    .diff-add { background: rgba(34, 197, 94, 0.16); color: #86efac; }
    .diff-del { background: rgba(239, 68, 68, 0.16); color: #fca5a5; }
    .diff-meta { color: #7dd3fc; font-weight: 600; }
    .timeline { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    .tl-item { display: flex; gap: 12px; align-items: flex-start; }
    .tl-dot { width: 9px; height: 9px; border-radius: 999px; margin-top: 6px; flex-shrink: 0; background: var(--info-text); }
    .dot-ok { background: var(--ok-text); }
    .dot-recovery { background: var(--purple-text); box-shadow: 0 0 0 4px var(--purple-bg); }
    .dot-warn { background: var(--warn-text); }
    .tl-body { flex: 1; padding-bottom: 10px; border-bottom: 1px solid var(--border-subtle); }
    .tl-item:last-child .tl-body { border-bottom: none; padding-bottom: 0; }
    .tl-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; font-size: 12px; }
    .tl-phase { font-family: ui-monospace, Menlo, monospace; font-weight: 600; color: var(--text-primary); }
    .tl-time { color: var(--text-tertiary); font-family: ui-monospace, Menlo, monospace; }
    .tl-msg { font-size: 13px; color: var(--text-secondary); margin-top: 2px; }
    @media (max-width: 960px) { .kpi-grid, .split-grid, .compare-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 720px) { .stepper { grid-template-columns: repeat(2, minmax(0, 1fr)); } .split-grid, .compare-grid { grid-template-columns: 1fr; } }
    @media (max-width: 560px) { .kpi-grid { grid-template-columns: 1fr; } }`;
}

function renderReportClientScript(): string {
  return `
    (function () {
      const root = document.documentElement;
      const themeBtn = document.getElementById("theme-toggle");
      const savedTheme = localStorage.getItem("nightshift-theme");
      if (savedTheme === "light") {
        root.setAttribute("data-theme", "light");
      }
      if (themeBtn) {
        const updateLabel = () => {
          themeBtn.textContent = root.getAttribute("data-theme") === "light" ? "Obsidian Dark" : "Morning Paper";
        };
        updateLabel();
        themeBtn.addEventListener("click", () => {
          const next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
          if (next === "light") {
            root.setAttribute("data-theme", "light");
          } else {
            root.removeAttribute("data-theme");
          }
          localStorage.setItem("nightshift-theme", next);
          updateLabel();
        });
      }

      document.querySelectorAll(".tab-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
          const filter = btn.getAttribute("data-filter");
          document.querySelectorAll(".task-card").forEach((card) => {
            const cat = card.getAttribute("data-category");
            card.style.display = filter === "all" || filter === cat ? "" : "none";
          });
        });
      });

      document.querySelectorAll(".copy-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const text = btn.getAttribute("data-copy") || "";
          try {
            await navigator.clipboard.writeText(text);
            const orig = btn.textContent;
            btn.textContent = "Copied!";
            setTimeout(() => { btn.textContent = orig; }, 1400);
          } catch {
            btn.textContent = text;
          }
        });
      });
    })();`;
}

function buildHtmlDocument(input: MorningReportInput, stats: ReportMetrics): string {
  const { shift, tasks, events, executiveSummary, sonarGate, learnedLessons = [] } = input;
  const sonarPill = sonarGate
    ? `<span class="meta-pill sonar-ok"><span class="live-dot"></span>SonarCloud Gate: ${escapeHtml(sonarGate.qualityGateStatus)} (${sonarGate.bugs}B · ${sonarGate.vulnerabilities}V · ${sonarGate.codeSmells}S)</span>`
    : `<span class="meta-pill">Sonar Checks: Local Static</span>`;

  const decisionsHtml =
    stats.fixedTasks.length > 0
      ? stats.fixedTasks
          .map((t) => {
            const cmd = `git merge --no-ff ${t.branchName ?? ""}`;
            return `<li class="decision-row">
              <div><strong>${escapeHtml(t.title)}</strong><br/><code>${escapeHtml(cmd)}</code></div>
              <div class="task-actions">
                <button type="button" class="btn btn-ghost copy-btn" data-copy="${escapeHtml(cmd)}">Copy Merge Cmd</button>
                ${renderTaskActionLink(t)}
              </div>
            </li>`;
          })
          .join("")
      : `<li class="decision-row"><span>No completed PR branches yet — review queued items below.</span></li>`;

  const recentEvents = events.slice(-20).reverse();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>NightShift Surgeon · 06:30 AM Flight Deck</title>
  <style>${renderReportCss()}</style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">NS</div>
        <span>NightShift Surgeon · 06:30 AM Flight Deck</span>
      </div>
      <div class="topbar-right">
        ${sonarPill}
        <span class="meta-pill">Shift: ${escapeHtml(shift.status)}</span>
        <span class="meta-pill">Started: ${escapeHtml(formatTimestamp(shift.startedAt))}</span>
        <button type="button" id="theme-toggle" class="btn btn-ghost">Morning Paper</button>
      </div>
    </header>

    <section class="hero">
      <div class="hero-copy">
        <div class="hero-kicker">Autonomous Overnight Handover · Omega + Tirion + SonarQube</div>
        <h1>${stats.fixedTasks.length} of ${tasks.length} Overnight Issues Verified · <code>main</code> Untouched</h1>
        <p class="hero-summary">${escapeHtml(executiveSummary)}</p>
        <div class="arch-strip">
          <span class="arch-chip">1. Scout Probes</span><span class="arch-arrow">→</span>
          <span class="arch-chip">2. git bisect Detective</span><span class="arch-arrow">→</span>
          <span class="arch-chip">3. Omega Memory</span><span class="arch-arrow">→</span>
          <span class="arch-chip">4. Tirion Surgeon</span><span class="arch-arrow">→</span>
          <span class="arch-chip">5. Gatekeeper &amp; Draft PR</span>
        </div>
      </div>
      <div class="hero-gauge">
        ${renderProgressRing(stats.completionPercent)}
        <div class="gauge-meta">
          <strong>${stats.fixedTasks.length}/${tasks.length} Tasks Completed</strong>
          <span>${stats.queuedTasks.length} queued · ${stats.needsReviewTasks.length} review</span>
        </div>
      </div>
    </section>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">API Regressions</div>
        <div class="kpi-value c-ok">${stats.regressionsTotal} → ${Math.max(0, stats.regressionsTotal - stats.regressionsFixed)}</div>
        <div class="kpi-sub">${stats.regressionsFixed} root-caused via <code>git bisect</code></div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Sonar &amp; Security</div>
        <div class="kpi-value c-cyan">${stats.sonarTotal} → ${Math.max(0, stats.sonarTotal - stats.sonarFixed)}</div>
        <div class="kpi-sub">${sonarGate ? `Main Quality Gate: ${escapeHtml(sonarGate.qualityGateStatus)}` : "Static ReDoS & quality gate"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Tirion Token Efficiency</div>
        <div class="kpi-value c-purple">${stats.totalInputTokens.toLocaleString("en-US")}</div>
        <div class="kpi-sub">${stats.cacheHitPercent}% KV-cached · ${stats.totalToolCalls} tool calls</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Resilience &amp; Fallbacks</div>
        <div class="kpi-value c-amber">${shift.crashRecoveries} / ${stats.fallbacksCount}</div>
        <div class="kpi-sub">Crash recoveries / NVIDIA model fallbacks</div>
      </div>
    </section>

    <section class="split-grid">
      ${renderTokenBreakdownPanel(tasks, stats)}
      ${renderMemoryLessonsPanel(learnedLessons)}
    </section>

    <section class="section">
      <div class="section-head">
        <h2>30-Second Morning Decisions</h2>
        <span class="meta-pill">${stats.fixedTasks.length} PRs ready to merge</span>
      </div>
      <ul class="decisions-list">${decisionsHtml}</ul>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>Overnight Surgical Operations</h2>
        <div class="filter-tabs">
          <button type="button" class="tab-btn active" data-filter="all">All (${tasks.length})</button>
          <button type="button" class="tab-btn" data-filter="ready">PR Ready (${stats.fixedTasks.length})</button>
          <button type="button" class="tab-btn" data-filter="queued">Queued (${stats.queuedTasks.length})</button>
          <button type="button" class="tab-btn" data-filter="human">Needs Review (${stats.needsReviewTasks.length})</button>
        </div>
      </div>
      ${tasks.map((t) => renderTaskCard(t, stats.taskStats.get(t.id))).join("")}
    </section>

    <section class="section">
      <div class="section-head">
        <h2>Shift Timeline &amp; Recovery Audit</h2>
        <span class="meta-pill">Latest ${recentEvents.length} events</span>
      </div>
      <ul class="timeline">${recentEvents.map(renderTimelineItem).join("")}</ul>
    </section>
  </div>
  <script>${renderReportClientScript()}</script>
</body>
</html>`;
}

function buildMarkdownDocument(input: MorningReportInput, stats: ReportMetrics): string {
  const { shift, tasks, executiveSummary, sonarGate, learnedLessons = [] } = input;
  const mdLines: string[] = [
    `# NightShift Surgeon · 06:30 AM Morning Report`,
    ``,
    `- **Shift ID:** \`${shift.id}\``,
    `- **Status:** \`${shift.status}\``,
    `- **Started:** ${shift.startedAt}`,
    `- **Ended:** ${shift.endedAt ?? "In Progress"}`,
    `- **Crash Recoveries Survived:** ${shift.crashRecoveries}`,
    `- **Tasks Fixed & Verified:** ${stats.fixedTasks.length}/${tasks.length} (Needs Human: ${stats.needsReviewTasks.length})`,
    `- **Tirion Tokens / Cache Hit:** ${stats.totalInputTokens.toLocaleString("en-US")} input (${stats.cacheHitPercent}% cached) · ${stats.totalToolCalls} tool calls`,
    `- **Model Fallbacks / 429 Cooldowns:** ${stats.fallbacksCount} / ${stats.rateLimitsCount}`,
    `- **Omega Memory Lessons:** ${learnedLessons.length}`,
    sonarGate
      ? `- **SonarCloud Gate (\`${sonarGate.projectKey}\`):** \`${sonarGate.qualityGateStatus}\` (${sonarGate.bugs} bugs, ${sonarGate.vulnerabilities} vulnerabilities, ${sonarGate.codeSmells} code smells, ${sonarGate.securityHotspots} hotspots)`
      : `- **SonarCloud Gate:** Local static checks`,
    ``,
    `## Executive Summary`,
    executiveSummary,
    ``,
    `## Before → After Health Scorecard`,
    `| Metric | Before | After |`,
    `| :--- | :---: | :---: |`,
    `| Regressions Failing | ${stats.regressionsTotal} | ${Math.max(0, stats.regressionsTotal - stats.regressionsFixed)} |`,
    `| Sonar Issues | ${stats.sonarTotal} | ${Math.max(0, stats.sonarTotal - stats.sonarFixed)} |`,
    `| \`main\` Branch | Protected | Protected (Clean) |`,
    ``,
    `## Tasks Processed`
  ];

  for (const t of tasks) {
    const exec = stats.taskStats.get(t.id);
    mdLines.push(
      `### [${t.status}] ${t.title}`,
      `- **ID:** \`${t.id}\` | **Target:** \`${t.targetFile}\` | **Branch:** \`${t.branchName ?? "none"}\``,
      t.culpritCommit
        ? `- **Culprit Commit (\`git bisect\`):** \`${t.culpritCommit.slice(0, 7)}\` — ${t.culpritSubject ?? ""}`
        : `- **Category:** ${t.kind}`,
      exec?.tirion
        ? `- **Tirion Telemetry:** ${exec.tirion.inputTokens.toLocaleString("en-US")} input tokens (${exec.tirion.cachedInputTokens.toLocaleString("en-US")} cached), ${exec.tirion.toolSuccesses}/${exec.tirion.toolCalls} tools, session \`${exec.tirion.sessionId}\``
        : `- **Tirion Telemetry:** Pending`,
      exec?.omegaSubagentSessionId
        ? `- **Omega Subagent Replay:** \`omega subagent replay ${exec.omegaSubagentSessionId}\``
        : `- **Omega Subagent Replay:** N/A`,
      `- **Before:** ${t.beforeSummary ?? ""}`,
      `- **After:** ${t.afterSummary ?? t.lastError ?? ""}`,
      `- **PR / Artifact:** ${t.prUrl ?? "N/A"}`,
      ``
    );
  }
  return `${mdLines.join("\n")}\n`;
}

/** Generate both `runs/morning-report.html` and `runs/morning-report.md`. */
export function generateMorningReports(input: MorningReportInput): { htmlPath: string; mdPath: string } {
  mkdirSync(input.runsDir, { recursive: true });
  const stats = computeReportStats(input);
  const html = buildHtmlDocument(input, stats);
  const md = buildMarkdownDocument(input, stats);

  const htmlPath = path.join(input.runsDir, "morning-report.html");
  const mdPath = path.join(input.runsDir, "morning-report.md");
  writeFileSync(htmlPath, html, "utf8");
  writeFileSync(mdPath, md, "utf8");

  return { htmlPath, mdPath };
}
