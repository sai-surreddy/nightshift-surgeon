import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BisectStep } from "./git-bisect.js";
import type { SonarCloudGateSummary } from "./probes.js";
import type {
  ModelTelemetryRecord,
  ShiftEventRecord,
  ShiftRecord,
  TaskRecord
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

function renderTaskCard(task: TaskRecord): string {
  const isSuccess = task.status === "VERIFIED" || task.status === "PR_OPENED";
  const badgeClass = isSuccess ? "badge-ok" : "badge-warn";
  const bisectSteps = parseBisectSteps(task.bisectStepsJson);

  const bisectHtml =
    bisectSteps.length > 0
      ? `<div class="bisect-trail">
          <div class="label">git bisect trail (${bisectSteps.length} steps)</div>
          <div class="chips">
            ${bisectSteps
              .map(
                (s) =>
                  `<span class="chip ${s.passed ? "chip-good" : "chip-bad"}">${escapeHtml(s.shortSha)} · ${s.passed ? "GOOD" : "BAD"}</span>`
              )
              .join("")}
          </div>
        </div>`
      : "";

  const culpritHtml = task.culpritCommit
    ? `<p class="meta"><strong>Culprit Commit:</strong> <code>${escapeHtml(task.culpritCommit.slice(0, 7))}</code> — ${escapeHtml(task.culpritSubject ?? "")}</p>`
    : "";

  const diffHtml = task.patchDiff
    ? `<details><summary>View Tirion Patch Diff</summary><pre><code>${escapeHtml(task.patchDiff)}</code></pre></details>`
    : "";

  return `
    <article class="card">
      <div class="card-head">
        <div>
          <span class="kind">${escapeHtml(task.kind.toUpperCase())}</span>
          <h3>${escapeHtml(task.title)}</h3>
        </div>
        <span class="badge ${badgeClass}">${escapeHtml(task.status)}</span>
      </div>
      <p class="meta"><strong>Target:</strong> <code>${escapeHtml(task.targetFile)}</code> · <strong>Branch:</strong> <code>${escapeHtml(task.branchName ?? "pending")}</code> · <strong>Attempts:</strong> ${task.attempts}</p>
      ${culpritHtml}
      <p class="meta"><strong>Before:</strong> ${escapeHtml(task.beforeSummary ?? "Detected failure")}</p>
      <p class="meta"><strong>After:</strong> ${escapeHtml(task.afterSummary ?? task.lastError ?? "Pending verification")}</p>
      ${bisectHtml}
      ${diffHtml}
    </article>`;
}

/** Generate both `runs/morning-report.html` and `runs/morning-report.md`. */
export function generateMorningReports(input: MorningReportInput): { htmlPath: string; mdPath: string } {
  mkdirSync(input.runsDir, { recursive: true });
  const { shift, tasks, telemetry, events, executiveSummary, sonarGate } = input;

  const fixedTasks = tasks.filter((t) => t.status === "VERIFIED" || t.status === "PR_OPENED");
  const needsReviewTasks = tasks.filter((t) => t.status === "NEEDS_HUMAN" || t.status === "ROLLED_BACK");
  const regressionsFixed = fixedTasks.filter((t) => t.kind === "regression").length;
  const regressionsTotal = tasks.filter((t) => t.kind === "regression").length;
  const sonarFixed = fixedTasks.filter((t) => t.kind === "sonar").length;
  const sonarTotal = tasks.filter((t) => t.kind === "sonar").length;
  const fallbacksCount = telemetry.filter((t) => t.status === "FALLBACK").length;
  const rateLimitsCount = telemetry.filter((t) => t.status === "RATE_LIMIT").length;
  const totalTokens = telemetry.reduce((sum, t) => sum + t.tokensUsed, 0);

  const decisionsHtml =
    fixedTasks.length > 0
      ? fixedTasks
          .map(
            (t) =>
              `<li><code>git merge --no-ff ${escapeHtml(t.branchName ?? "")}</code> — ${escapeHtml(t.title)} (${escapeHtml(t.prUrl ?? "staged locally")})</li>`
          )
          .join("")
      : "<li>No ready branches yet — inspect pending tasks below.</li>";

  const recentEvents = events.slice(-25).reverse();
  const eventsHtml = recentEvents
    .map(
      (e) =>
        `<tr><td><code>${escapeHtml(e.createdAt)}</code></td><td><span class="phase">${escapeHtml(e.phase)}</span></td><td>${escapeHtml(e.message)}</td></tr>`
    )
    .join("");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>NightShift Surgeon · 06:30 AM Flight Deck</title>
  <style>
    :root { --bg: #0b1020; --panel: #131b31; --border: #253252; --text: #e6ecff; --muted: #9aa9cc; --green: #2ee59d; --amber: #ffbe55; --red: #ff6b7a; --cyan: #58c4ff; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: radial-gradient(circle at top right, #182548, var(--bg) 55%); color: var(--text); line-height: 1.5; padding: 32px 20px; }
    .wrap { max-width: 1080px; margin: 0 auto; }
    .hero { background: linear-gradient(135deg, #162241, #10172b); border: 1px solid var(--border); border-radius: 16px; padding: 28px; margin-bottom: 24px; }
    .eyebrow { color: var(--cyan); font-size: 12px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; }
    h1 { margin: 8px 0 10px; font-size: 30px; }
    .exec { color: var(--muted); font-size: 16px; margin: 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin-bottom: 24px; }
    .stat { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .stat .num { font-size: 26px; font-weight: 800; color: var(--green); }
    .stat .lbl { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; }
    .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 20px; margin-bottom: 24px; }
    .panel h2 { margin-top: 0; font-size: 18px; }
    .card { background: #0f1629; border: 1px solid var(--border); border-radius: 12px; padding: 18px; margin-bottom: 14px; }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
    .card-head h3 { margin: 4px 0 8px; font-size: 17px; }
    .kind { font-size: 11px; color: var(--cyan); font-weight: 700; letter-spacing: .08em; }
    .badge { padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; white-space: nowrap; }
    .badge-ok { background: rgba(46, 229, 157, 0.14); color: var(--green); border: 1px solid rgba(46, 229, 157, 0.35); }
    .badge-warn { background: rgba(255, 190, 85, 0.14); color: var(--amber); border: 1px solid rgba(255, 190, 85, 0.35); }
    .meta { margin: 4px 0; color: var(--muted); font-size: 14px; }
    .bisect-trail { margin-top: 10px; }
    .label { font-size: 12px; color: var(--muted); margin-bottom: 6px; text-transform: uppercase; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip { font-size: 12px; padding: 3px 8px; border-radius: 6px; font-family: ui-monospace, monospace; }
    .chip-good { background: rgba(46, 229, 157, 0.12); color: var(--green); border: 1px solid rgba(46, 229, 157, 0.3); }
    .chip-bad { background: rgba(255, 107, 122, 0.12); color: var(--red); border: 1px solid rgba(255, 107, 122, 0.3); }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
    pre { background: #080c17; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow-x: auto; color: #cfe0ff; }
    details { margin-top: 10px; }
    summary { cursor: pointer; color: var(--cyan); font-size: 13px; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; }
    .phase { color: var(--cyan); font-weight: 600; }
  </style>
</head>
<body>
  <div class="wrap">
    <section class="hero">
      <div class="eyebrow">NightShift Surgeon · 06:30 AM Flight Deck · Shift ${escapeHtml(shift.id)}</div>
      <h1>${fixedTasks.length} of ${tasks.length} Overnight Issues Healed · main Protected</h1>
      <p class="exec">${escapeHtml(executiveSummary)}</p>
    </section>

    <section class="grid">
      <div class="stat"><div class="num">${regressionsTotal} → ${Math.max(0, regressionsTotal - regressionsFixed)}</div><div class="lbl">Regressions Remaining</div></div>
      <div class="stat"><div class="num">${sonarTotal} → ${Math.max(0, sonarTotal - sonarFixed)}</div><div class="lbl">Sonar Issues Remaining</div></div>
      <div class="stat"><div class="num">${shift.crashRecoveries}</div><div class="lbl">Crash Recoveries Survived</div></div>
      <div class="stat"><div class="num">${fallbacksCount} / ${rateLimitsCount}</div><div class="lbl">Model Fallbacks / 429 Waits</div></div>
      <div class="stat"><div class="num">${totalTokens.toLocaleString()}</div><div class="lbl">Omega Tokens Tracked</div></div>
      <div class="stat"><div class="num">${escapeHtml(sonarGate?.qualityGateStatus ?? "LOCAL")}</div><div class="lbl">SonarCloud Gate (${sonarGate ? `${sonarGate.bugs}B/${sonarGate.vulnerabilities}V/${sonarGate.codeSmells}S` : "local"})</div></div>
    </section>

    <section class="panel">
      <h2>30-Second Morning Decisions</h2>
      <ul>${decisionsHtml}</ul>
    </section>

    <section class="panel">
      <h2>Overnight Surgical Operations (${tasks.length})</h2>
      ${tasks.map(renderTaskCard).join("")}
    </section>

    <section class="panel">
      <h2>Shift Timeline & Crash-Recovery Log (Latest ${recentEvents.length})</h2>
      <table>
        <thead><tr><th>Timestamp</th><th>Phase</th><th>Event</th></tr></thead>
        <tbody>${eventsHtml}</tbody>
      </table>
    </section>
  </div>
</body>
</html>`;

  const mdLines: string[] = [
    `# NightShift Surgeon · 06:30 AM Morning Report`,
    ``,
    `- **Shift ID:** \`${shift.id}\``,
    `- **Status:** \`${shift.status}\``,
    `- **Started:** ${shift.startedAt}`,
    `- **Ended:** ${shift.endedAt ?? "In Progress"}`,
    `- **Crash Recoveries Survived:** ${shift.crashRecoveries}`,
    `- **Tasks Fixed & Verified:** ${fixedTasks.length}/${tasks.length} (Needs Human: ${needsReviewTasks.length})`,
    `- **Model Fallbacks / 429 Cooldowns:** ${fallbacksCount} / ${rateLimitsCount}`,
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
    `| Regressions Failing | ${regressionsTotal} | ${Math.max(0, regressionsTotal - regressionsFixed)} |`,
    `| Sonar Issues | ${sonarTotal} | ${Math.max(0, sonarTotal - sonarFixed)} |`,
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

  const htmlPath = path.join(input.runsDir, "morning-report.html");
  const mdPath = path.join(input.runsDir, "morning-report.md");
  writeFileSync(htmlPath, html, "utf8");
  writeFileSync(mdPath, `${mdLines.join("\n")}\n`, "utf8");

  return { htmlPath, mdPath };
}
