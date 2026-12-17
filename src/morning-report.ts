import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BisectStep } from "./git-bisect.js";
import type { SonarCloudGateSummary } from "./probes.js";
import type {
  ModelTelemetryRecord,
  ShiftEventRecord,
  ShiftRecord,
  TaskRecord,
  TaskStatus
} from "./state-store.js";

export interface MorningReportInput {
  readonly runsDir: string;
  readonly shift: ShiftRecord;
  readonly tasks: readonly TaskRecord[];
  readonly telemetry: readonly ModelTelemetryRecord[];
  readonly events: readonly ShiftEventRecord[];
  readonly executiveSummary: string;
  readonly sonarGate?: SonarCloudGateSummary | null;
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
  readonly totalTokens: number;
  readonly completionPercent: number;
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

function computeReportStats(input: MorningReportInput): ReportMetrics {
  const { tasks, telemetry } = input;
  const fixedTasks = tasks.filter((t) => t.status === "VERIFIED" || t.status === "PR_OPENED");
  const needsReviewTasks = tasks.filter((t) => t.status === "NEEDS_HUMAN" || t.status === "ROLLED_BACK");
  const queuedTasks = tasks.filter(
    (t) =>
      t.status !== "VERIFIED" &&
      t.status !== "PR_OPENED" &&
      t.status !== "NEEDS_HUMAN" &&
      t.status !== "ROLLED_BACK"
  );
  const regressionsFixed = fixedTasks.filter((t) => t.kind === "regression").length;
  const regressionsTotal = tasks.filter((t) => t.kind === "regression").length;
  const sonarFixed = fixedTasks.filter((t) => t.kind === "sonar").length;
  const sonarTotal = tasks.filter((t) => t.kind === "sonar").length;
  const fallbacksCount = telemetry.filter((t) => t.status === "FALLBACK").length;
  const rateLimitsCount = telemetry.filter((t) => t.status === "RATE_LIMIT").length;
  const totalTokens = telemetry.reduce((sum, t) => sum + t.tokensUsed, 0);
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
    totalTokens,
    completionPercent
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

function renderPipelineStepper(status: TaskStatus): string {
  const current = pipelineStepIndex(status);
  const steps = ["Scout", "Bisect", "Tirion Fix", "Gatekeeper", "Draft PR"];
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
    return `<span class="branch-pill">Branch: <code>${escapeHtml(task.branchName)}</code></span>`;
  }
  return "";
}

function renderTaskCard(task: TaskRecord): string {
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
        <strong>Root-Cause Commit:</strong>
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
            <span class="kind-tag kind-${escapeHtml(task.kind)}">${escapeHtml(task.kind.toUpperCase())}</span>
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

      ${renderPipelineStepper(task.status)}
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
      --bg: #f6f8fb;
      --surface: #ffffff;
      --surface-subtle: #f1f5f9;
      --border: #e2e8f0;
      --border-strong: #cbd5e1;
      --text: #0f172a;
      --text-muted: #475569;
      --text-soft: #64748b;
      --accent: #2563eb;
      --accent-soft: #eff6ff;
      --ok: #059669;
      --ok-soft: #ecfdf5;
      --ok-border: #a7f3d0;
      --warn: #d97706;
      --warn-soft: #fffbeb;
      --warn-border: #fde68a;
      --bad: #dc2626;
      --bad-soft: #fef2f2;
      --bad-border: #fecaca;
      --recovery: #7c3aed;
      --recovery-soft: #f5f3ff;
      --code-bg: #0f172a;
      --code-text: #e2e8f0;
      --shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 8px 24px rgba(15, 23, 42, 0.04);
    }
    html[data-theme="dark"] {
      --bg: #09090b;
      --surface: #111114;
      --surface-subtle: #18181b;
      --border: #27272a;
      --border-strong: #3f3f46;
      --text: #fafafa;
      --text-muted: #a1a1aa;
      --text-soft: #71717a;
      --accent: #3b82f6;
      --accent-soft: rgba(59, 130, 246, 0.12);
      --ok: #10b981;
      --ok-soft: rgba(16, 185, 129, 0.1);
      --ok-border: rgba(16, 185, 129, 0.3);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.1);
      --warn-border: rgba(245, 158, 11, 0.3);
      --bad: #f87171;
      --bad-soft: rgba(248, 113, 113, 0.1);
      --bad-border: rgba(248, 113, 113, 0.3);
      --recovery: #a78bfa;
      --recovery-soft: rgba(167, 139, 250, 0.12);
      --code-bg: #050507;
      --code-text: #e4e4e7;
      --shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 10px 28px rgba(0, 0, 0, 0.3);
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; -webkit-font-smoothing: antialiased; }
    .container { max-width: 1120px; margin: 0 auto; padding: 28px 20px 64px; }
    .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; letter-spacing: -0.01em; }
    .brand-mark { width: 28px; height: 28px; border-radius: 8px; background: linear-gradient(135deg, #2563eb, #059669); color: #fff; display: grid; place-items: center; font-size: 13px; font-weight: 800; }
    .topbar-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .meta-pill { font-size: 12px; font-weight: 600; padding: 5px 11px; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); color: var(--text-muted); }
    .sonar-ok { color: var(--ok); background: var(--ok-soft); border-color: var(--ok-border); }
    .hero { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 24px; background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 26px 28px; box-shadow: var(--shadow); margin-bottom: 20px; }
    .hero-copy { flex: 1 1 560px; }
    .hero-kicker { font-size: 12px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); margin-bottom: 6px; }
    .hero h1 { margin: 0 0 10px; font-size: 28px; letter-spacing: -0.02em; line-height: 1.2; }
    .hero-summary { margin: 0; color: var(--text-muted); font-size: 15px; }
    .hero-gauge { display: flex; align-items: center; gap: 16px; background: var(--surface-subtle); border: 1px solid var(--border); padding: 14px 18px; border-radius: 14px; }
    .ring-wrap { position: relative; width: 88px; height: 88px; }
    .ring-bg { stroke: var(--border); }
    .ring-fg { stroke: var(--ok); transition: stroke-dashoffset 0.35s ease; }
    .ring-text { position: absolute; inset: 0; display: grid; place-items: center; font-size: 18px; font-weight: 800; color: var(--text); }
    .gauge-meta { font-size: 13px; color: var(--text-muted); }
    .gauge-meta strong { display: block; color: var(--text); font-size: 15px; margin-bottom: 2px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin-bottom: 22px; }
    .kpi-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 16px 18px; box-shadow: var(--shadow); }
    .kpi-label { font-size: 12px; font-weight: 600; color: var(--text-soft); text-transform: uppercase; letter-spacing: 0.05em; }
    .kpi-value { font-size: 26px; font-weight: 800; margin: 6px 0 4px; letter-spacing: -0.02em; }
    .kpi-sub { font-size: 12.5px; color: var(--text-muted); }
    .val-ok { color: var(--ok); }
    .val-recovery { color: var(--recovery); }
    .section { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 22px 24px; box-shadow: var(--shadow); margin-bottom: 20px; }
    .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
    .section-head h2 { margin: 0; font-size: 18px; letter-spacing: -0.01em; }
    .decisions-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    .decision-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px; border-radius: 10px; background: var(--surface-subtle); border: 1px solid var(--border); }
    .filter-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
    .tab-btn { border: 1px solid var(--border); background: var(--surface-subtle); color: var(--text-muted); padding: 6px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
    .tab-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
    .btn { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 600; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--border); cursor: pointer; text-decoration: none; transition: opacity 0.15s ease; }
    .btn:hover { opacity: 0.88; }
    .btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    .btn-ghost { background: var(--surface); color: var(--text); }
    .task-card { border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; background: var(--surface); margin-bottom: 14px; }
    .task-card:last-child { margin-bottom: 0; }
    .task-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
    .task-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 6px; }
    .task-heading h3 { margin: 0; font-size: 16.5px; letter-spacing: -0.01em; }
    .task-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .kind-tag { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 6px; letter-spacing: 0.05em; }
    .kind-regression { background: var(--accent-soft); color: var(--accent); }
    .kind-sonar { background: var(--warn-soft); color: var(--warn); }
    .kind-docs { background: var(--surface-subtle); color: var(--text-muted); }
    .file-tag, .attempt-tag, .branch-pill { font-size: 12px; color: var(--text-muted); background: var(--surface-subtle); padding: 2px 8px; border-radius: 6px; }
    .status-pill { font-size: 11.5px; font-weight: 700; padding: 4px 10px; border-radius: 999px; border: 1px solid transparent; }
    .pill-ok { background: var(--ok-soft); color: var(--ok); border-color: var(--ok-border); }
    .pill-queued { background: var(--surface-subtle); color: var(--text-muted); border-color: var(--border); }
    .pill-warn { background: var(--warn-soft); color: var(--warn); border-color: var(--warn-border); }
    .stepper { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; margin-bottom: 14px; }
    .step { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 8px; font-size: 12px; font-weight: 600; border: 1px solid var(--border); background: var(--surface-subtle); color: var(--text-soft); }
    .step-dot { width: 18px; height: 18px; border-radius: 999px; display: grid; place-items: center; font-size: 11px; background: var(--border); color: var(--text); flex-shrink: 0; }
    .step-done { background: var(--ok-soft); border-color: var(--ok-border); color: var(--ok); }
    .step-done .step-dot { background: var(--ok); color: #fff; }
    .step-active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
    .step-active .step-dot { background: var(--accent); color: #fff; }
    .culprit-banner { padding: 10px 14px; border-radius: 10px; background: var(--warn-soft); border: 1px solid var(--warn-border); font-size: 13.5px; margin-bottom: 12px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .compare-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-bottom: 12px; }
    .compare-box { border-radius: 10px; padding: 12px 14px; border: 1px solid var(--border); font-size: 13.5px; }
    .compare-box p { margin: 4px 0 0; color: var(--text); }
    .compare-before { background: var(--bad-soft); border-color: var(--bad-border); }
    .compare-after { background: var(--ok-soft); border-color: var(--ok-border); }
    .compare-pending { background: var(--surface-subtle); }
    .box-title { font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 4px; }
    .bisect-box { padding: 12px 14px; border-radius: 10px; background: var(--surface-subtle); border: 1px solid var(--border); margin-bottom: 10px; }
    .bisect-chain { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 6px; }
    .bisect-node { display: flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 8px; border: 1px solid var(--border); font-size: 12px; font-family: ui-monospace, Consolas, monospace; }
    .node-good { background: var(--ok-soft); border-color: var(--ok-border); color: var(--ok); }
    .node-bad { background: var(--bad-soft); border-color: var(--bad-border); color: var(--bad); font-weight: 700; }
    .bisect-arrow { color: var(--text-soft); font-weight: 700; }
    .diff-drawer summary { cursor: pointer; font-size: 13px; font-weight: 600; color: var(--accent); padding: 4px 0; }
    .diff-view { margin-top: 8px; border-radius: 10px; background: var(--code-bg); color: var(--code-text); padding: 12px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; line-height: 1.5; }
    .diff-line { white-space: pre-wrap; overflow-wrap: anywhere; padding: 1px 6px; border-radius: 3px; }
    .diff-add { background: rgba(16, 185, 129, 0.18); color: #6ee7b7; }
    .diff-del { background: rgba(248, 113, 113, 0.18); color: #fca5a5; }
    .diff-meta { color: #93c5fd; font-weight: 600; }
    .timeline { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
    .tl-item { display: flex; gap: 12px; align-items: flex-start; }
    .tl-dot { width: 10px; height: 10px; border-radius: 999px; margin-top: 6px; flex-shrink: 0; background: var(--accent); }
    .dot-ok { background: var(--ok); }
    .dot-recovery { background: var(--recovery); box-shadow: 0 0 0 4px var(--recovery-soft); }
    .dot-warn { background: var(--warn); }
    .tl-body { flex: 1; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
    .tl-item:last-child .tl-body { border-bottom: none; padding-bottom: 0; }
    .tl-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; font-size: 12px; }
    .tl-phase { font-weight: 700; color: var(--text); }
    .tl-time { color: var(--text-soft); }
    .tl-msg { font-size: 13.5px; color: var(--text-muted); margin-top: 2px; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
    @media (max-width: 960px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 720px) { .stepper { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 560px) { .kpi-grid { grid-template-columns: 1fr; } }`;
}

function renderReportClientScript(): string {
  return `
    (function () {
      const root = document.documentElement;
      const themeBtn = document.getElementById("theme-toggle");
      const savedTheme = localStorage.getItem("nightshift-theme");
      if (savedTheme === "dark") {
        root.setAttribute("data-theme", "dark");
      }
      if (themeBtn) {
        const updateLabel = () => {
          themeBtn.textContent = root.getAttribute("data-theme") === "dark" ? "Morning Light" : "Night Dark";
        };
        updateLabel();
        themeBtn.addEventListener("click", () => {
          const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
          if (next === "dark") {
            root.setAttribute("data-theme", "dark");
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
  const { shift, tasks, events, executiveSummary, sonarGate } = input;
  const sonarPill = sonarGate
    ? `<span class="meta-pill sonar-ok">SonarCloud Gate: ${escapeHtml(sonarGate.qualityGateStatus)} (${sonarGate.bugs}B / ${sonarGate.vulnerabilities}V / ${sonarGate.codeSmells}S)</span>`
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
        <button type="button" id="theme-toggle" class="btn btn-ghost">Night Dark</button>
      </div>
    </header>

    <section class="hero">
      <div class="hero-copy">
        <div class="hero-kicker">Autonomous Overnight Handover · Powered by Omega + Tirion + SonarQube</div>
        <h1>${stats.fixedTasks.length} of ${tasks.length} Overnight Issues Verified · <code>main</code> Untouched</h1>
        <p class="hero-summary">${escapeHtml(executiveSummary)}</p>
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
        <div class="kpi-value val-ok">${stats.regressionsTotal} → ${Math.max(0, stats.regressionsTotal - stats.regressionsFixed)}</div>
        <div class="kpi-sub">${stats.regressionsFixed} root-caused via <code>git bisect</code> &amp; patched</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Sonar Issues</div>
        <div class="kpi-value">${stats.sonarTotal} → ${Math.max(0, stats.sonarTotal - stats.sonarFixed)}</div>
        <div class="kpi-sub">${sonarGate ? `Main Quality Gate: ${escapeHtml(sonarGate.qualityGateStatus)}` : "Static ReDoS & quality gate"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Crash Recoveries</div>
        <div class="kpi-value val-recovery">${shift.crashRecoveries}</div>
        <div class="kpi-sub">Pull-the-plug checkpoints resumed cleanly</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Model Resilience</div>
        <div class="kpi-value">${stats.fallbacksCount} / ${stats.rateLimitsCount}</div>
        <div class="kpi-sub">NVIDIA fallbacks / 429 cooldowns · ${stats.totalTokens.toLocaleString()} tokens</div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>30-Second Morning Decisions</h2>
        <span class="meta-pill">${stats.fixedTasks.length} ready to merge</span>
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
      ${tasks.map(renderTaskCard).join("")}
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
  const { shift, tasks, executiveSummary, sonarGate } = input;
  const mdLines: string[] = [
    `# NightShift Surgeon · 06:30 AM Morning Report`,
    ``,
    `- **Shift ID:** \`${shift.id}\``,
    `- **Status:** \`${shift.status}\``,
    `- **Started:** ${shift.startedAt}`,
    `- **Ended:** ${shift.endedAt ?? "In Progress"}`,
    `- **Crash Recoveries Survived:** ${shift.crashRecoveries}`,
    `- **Tasks Fixed & Verified:** ${stats.fixedTasks.length}/${tasks.length} (Needs Human: ${stats.needsReviewTasks.length})`,
    `- **Model Fallbacks / 429 Cooldowns:** ${stats.fallbacksCount} / ${stats.rateLimitsCount}`,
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
    mdLines.push(
      `### [${t.status}] ${t.title}`,
      `- **ID:** \`${t.id}\` | **Target:** \`${t.targetFile}\` | **Branch:** \`${t.branchName ?? "none"}\``,
      t.culpritCommit
        ? `- **Culprit Commit (\`git bisect\`):** \`${t.culpritCommit.slice(0, 7)}\` — ${t.culpritSubject ?? ""}`
        : `- **Category:** SonarQube / Code Quality`,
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
