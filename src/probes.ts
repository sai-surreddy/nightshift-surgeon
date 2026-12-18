import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { NightShiftConfig } from "./config.js";
import type { TaskKind } from "./state-store.js";

const execFileAsync = promisify(execFile);

export interface ProbeCheckResult {
  readonly probeId: string;
  readonly kind: TaskKind;
  readonly title: string;
  readonly targetFile: string;
  readonly passed: boolean;
  readonly summary: string;
  readonly sourceMetadata?: string;
}

interface HttpProbeCase {
  readonly probeId: string;
  readonly title: string;
  readonly targetFile: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly assertResponse: (status: number, body: Record<string, unknown>) => string | null;
}

const HTTP_PROBES: readonly HttpProbeCase[] = [
  {
    probeId: "reg-promo-flat500-clamp",
    title: "FLAT500 promo discount exceeds small order subtotal",
    targetFile: "src/invoice.ts",
    method: "POST",
    path: "/api/promos/apply",
    body: { subtotalCents: 300, promoCode: "FLAT500" },
    assertResponse(status, body) {
      if (status !== 200) {
        return `Expected HTTP 200, got ${status}`;
      }
      if (Number(body.discountCents) > 300 || Number(body.finalCents) < 0) {
        return `Discount ${body.discountCents} exceeded subtotal 300 (finalCents=${body.finalCents})`;
      }
      return null;
    }
  },
  {
    probeId: "reg-invoice-tax-rounding",
    title: "Regional tax rounding drifts by 1 cent on fractional cents",
    targetFile: "src/invoice.ts",
    method: "POST",
    path: "/api/invoices/calculate",
    body: {
      items: [{ sku: "pro-plan", unitPriceCents: 1999, quantity: 1 }],
      region: "US_CA"
    },
    assertResponse(status, body) {
      if (status !== 200) {
        return `Expected HTTP 200, got ${status}`;
      }
      if (Number(body.taxCents) !== 165 || Number(body.totalCents) !== 2164) {
        return `Expected taxCents=165 totalCents=2164, got taxCents=${body.taxCents} totalCents=${body.totalCents}`;
      }
      return null;
    }
  },
  {
    probeId: "reg-webhook-short-signature-500",
    title: "Short hex webhook signature crashes server with HTTP 500 instead of 401",
    targetFile: "src/webhook.ts",
    method: "POST",
    path: "/api/webhooks/verify",
    headers: { "x-pulsepay-signature": "abcd" },
    body: { id: "evt_9", type: "invoice.paid", invoiceId: "inv_9" },
    assertResponse(status) {
      if (status !== 401) {
        return `Expected HTTP 401 for invalid signature length, got HTTP ${status}`;
      }
      return null;
    }
  }
];

async function startTargetServer(repoDir: string): Promise<{ port: number; proc: ChildProcess }> {
  const port = 41000 + Math.floor(Math.random() * 5000);
  const proc = spawn(process.execPath, ["src/server.ts"], {
    cwd: repoDir,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        return { port, proc };
      }
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  proc.kill();
  throw new Error(`Target server in ${repoDir} failed to respond on port ${port}`);
}

/** Run live HTTP probes against a booted target server instance. */
export async function runLiveHttpProbes(repoDir: string, probeIdFilter?: string): Promise<ProbeCheckResult[]> {
  if (!existsSync(path.join(repoDir, "src", "server.ts"))) {
    return [];
  }
  const selected = probeIdFilter ? HTTP_PROBES.filter((p) => p.probeId === probeIdFilter) : HTTP_PROBES;
  if (selected.length === 0) {
    return [];
  }

  const { port, proc } = await startTargetServer(repoDir);
  const results: ProbeCheckResult[] = [];
  try {
    for (const probe of selected) {
      const res = await fetch(`http://127.0.0.1:${port}${probe.path}`, {
        method: probe.method,
        headers: { "content-type": "application/json", ...(probe.headers ?? {}) },
        body: probe.body ? JSON.stringify(probe.body) : undefined
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const failure = probe.assertResponse(res.status, json);
      results.push({
        probeId: probe.probeId,
        kind: "regression",
        title: probe.title,
        targetFile: probe.targetFile,
        passed: failure === null,
        summary: failure ?? `HTTP ${res.status} verified cleanly`
      });
    }
  } finally {
    proc.kill();
  }
  return results;
}

/** Scan target repo source files for SonarQube-class code quality & ReDoS issues. */
export function runStaticQualityProbes(repoDir: string, probeIdFilter?: string): ProbeCheckResult[] {
  const results: ProbeCheckResult[] = [];
  const srcDir = path.join(repoDir, "src");
  if (!existsSync(srcDir)) {
    return results;
  }

  const tsFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
  for (const file of tsFiles) {
    const content = readFileSync(path.join(srcDir, file), "utf8");
    const redosMatch = content.includes("([a-f0-9]+)+") || content.includes("([a-zA-Z0-9]+)+");
    const probeId = `sonar-redos-${file.replace(/\.ts$/, "")}`;
    const shouldInclude = !probeIdFilter || probeIdFilter === probeId;
    if (shouldInclude && (file === "webhook.ts" || redosMatch)) {
      results.push({
        probeId,
        kind: "sonar",
        title: `Eliminate catastrophic backtracking regex (ReDoS) in src/${file}`,
        targetFile: `src/${file}`,
        passed: !redosMatch,
        summary: redosMatch
          ? `Nested quantifier regex detected in src/${file} (Sonar security hotspot S5852)`
          : `No nested quantifier regexes in src/${file}`
      });
    }
  }

  return results;
}

/** Universal Scanner A: Detect failing unit tests in any Node/TS repo. */
export async function runUniversalTestProbe(repoDir: string): Promise<ProbeCheckResult[]> {
  const testsDir = path.join(repoDir, "tests");
  if (!existsSync(testsDir)) {
    return [];
  }
  try {
    await execFileAsync(process.execPath, ["--test", "tests/*.test.ts"], {
      cwd: repoDir,
      timeout: 30_000
    });
    return [];
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const snippet = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim().slice(0, 450);
    return [
      {
        probeId: "test-suite-failure",
        kind: "test_failure",
        title: "Repair failing target repository unit tests",
        targetFile: "tests/",
        passed: false,
        summary: snippet || err.message || "Unit test run failed"
      }
    ];
  }
}

function extractApiRoutes(serverSource: string): string[] {
  const routes: string[] = [];
  for (const line of serverSource.split(/\r?\n/)) {
    const marker = 'url === "/api/';
    const idx = line.indexOf(marker);
    if (idx === -1) {
      continue;
    }
    const start = idx + 'url === "'.length;
    const end = line.indexOf('"', start);
    if (end > start) {
      routes.push(line.slice(start, end));
    }
  }
  return [...new Set(routes)];
}

/** Universal Scanner B: Detect undocumented HTTP API endpoints in README.md. */
export function runDocsDriftProbes(repoDir: string): ProbeCheckResult[] {
  const serverPath = path.join(repoDir, "src", "server.ts");
  const readmePath = path.join(repoDir, "README.md");
  if (!existsSync(serverPath) || !existsSync(readmePath)) {
    return [];
  }
  const serverCode = readFileSync(serverPath, "utf8");
  const readme = readFileSync(readmePath, "utf8");
  const missing = extractApiRoutes(serverCode).filter((route) => !readme.includes(route));
  if (missing.length === 0) {
    return [];
  }
  return [
    {
      probeId: "docs-readme-drift",
      kind: "docs",
      title: `Sync undocumented API routes in README.md (${missing.join(", ")})`,
      targetFile: "README.md",
      passed: false,
      summary: `Routes implemented in src/server.ts but missing from README.md: ${missing.join(", ")}`
    }
  ];
}

/** Universal Scanner C: Pull open GitHub issues tagged `nightshift` or `bug`. */
export async function runGitHubIssuesProbes(config?: NightShiftConfig): Promise<ProbeCheckResult[]> {
  if (!config?.githubOwner || !config.githubRepo) {
    return [];
  }
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "nightshift-surgeon"
  };
  if (config.githubToken) {
    headers.Authorization = `Bearer ${config.githubToken}`;
  }
  try {
    const res = await fetch(
      `https://api.github.com/repos/${config.githubOwner}/${config.githubRepo}/issues?state=open&per_page=10`,
      { headers }
    );
    if (!res.ok) {
      return [];
    }
    const items = (await res.json()) as Array<{
      number: number;
      title: string;
      body?: string | null;
      pull_request?: unknown;
      labels?: Array<{ name?: string }>;
      html_url: string;
    }>;
    const eligible = items.filter((item) => {
      if (item.pull_request) {
        return false;
      }
      const names = (item.labels ?? []).map((l) => (l.name ?? "").toLowerCase());
      return names.includes("nightshift") || names.includes("bug") || names.length === 0;
    });
    return eligible.slice(0, 3).map((issue) => ({
      probeId: `gh-issue-${issue.number}`,
      kind: "github_issue",
      title: `GitHub #${issue.number}: ${issue.title}`,
      targetFile: "src/",
      passed: false,
      summary: (issue.body ?? issue.title).trim().slice(0, 400),
      sourceMetadata: JSON.stringify({ issueNumber: issue.number, url: issue.html_url })
    }));
  } catch {
    return [];
  }
}

/** Universal Scanner D: Fetch open SonarCloud issues for a SonarCloud-monitored target project. */
export async function runSonarTargetIssuesProbes(config?: NightShiftConfig): Promise<ProbeCheckResult[]> {
  if (!config?.targetSonarProjectKey) {
    return [];
  }
  let host = config.sonarHostUrl ?? "https://sonarcloud.io";
  while (host.endsWith("/")) {
    host = host.slice(0, -1);
  }
  const headers: Record<string, string> = {};
  if (config.sonarToken) {
    headers.Authorization = `Basic ${Buffer.from(`${config.sonarToken}:`).toString("base64")}`;
  }
  try {
    const res = await fetch(
      `${host}/api/issues/search?componentKeys=${encodeURIComponent(config.targetSonarProjectKey)}&resolved=false&ps=5`,
      { headers }
    );
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as {
      issues?: Array<{ key: string; severity: string; type: string; component: string; line?: number; message: string }>;
    };
    return (data.issues ?? []).map((iss) => {
      const colonIdx = iss.component.indexOf(":");
      const file = colonIdx >= 0 ? iss.component.slice(colonIdx + 1) : iss.component;
      return {
        probeId: `sonar-cloud-${iss.key}`,
        kind: "sonar",
        title: `[Sonar ${iss.severity}] ${iss.message}`,
        targetFile: file,
        passed: false,
        summary: `${iss.type} in ${file}${iss.line ? `:${iss.line}` : ""} — ${iss.message}`,
        sourceMetadata: JSON.stringify({ sonarKey: iss.key, severity: iss.severity, type: iss.type })
      };
    });
  } catch {
    return [];
  }
}

/** Execute any probe by ID during `git bisect` or Gatekeeper re-verification. */
export async function runProbeById(repoDir: string, probeId: string): Promise<ProbeCheckResult> {
  if (probeId === "test-suite-failure") {
    const res = await runUniversalTestProbe(repoDir);
    return (
      res[0] ?? {
        probeId,
        kind: "test_failure",
        title: "Repair failing target repository unit tests",
        targetFile: "tests/",
        passed: true,
        summary: "All unit tests passed"
      }
    );
  }
  if (probeId === "docs-readme-drift") {
    const res = runDocsDriftProbes(repoDir);
    return (
      res[0] ?? {
        probeId,
        kind: "docs",
        title: "Sync README.md API routes",
        targetFile: "README.md",
        passed: true,
        summary: "README.md documents all API routes"
      }
    );
  }
  if (probeId.startsWith("sonar-")) {
    const found = runStaticQualityProbes(repoDir, probeId);
    if (found.length > 0) {
      return found[0];
    }
    return {
      probeId,
      kind: "sonar",
      title: probeId,
      targetFile: "src/",
      passed: true,
      summary: "No matching static quality violation found"
    };
  }
  if (probeId.startsWith("gh-issue-")) {
    const testRes = await runUniversalTestProbe(repoDir);
    return {
      probeId,
      kind: "github_issue",
      title: probeId,
      targetFile: "src/",
      passed: testRes.length === 0,
      summary: testRes.length === 0 ? "Target test suite passed" : testRes[0].summary
    };
  }

  const httpResults = await runLiveHttpProbes(repoDir, probeId);
  if (httpResults.length === 0) {
    throw new Error(`Unknown probeId: ${probeId}`);
  }
  return httpResults[0];
}

/** Run all local + universal Scout probes across the target repository. */
export async function runAllProbes(repoDir: string, config?: NightShiftConfig): Promise<ProbeCheckResult[]> {
  const [http, universalTests, ghIssues, sonarCloudIssues] = await Promise.all([
    runLiveHttpProbes(repoDir),
    runUniversalTestProbe(repoDir),
    runGitHubIssuesProbes(config),
    runSonarTargetIssuesProbes(config)
  ]);
  const quality = runStaticQualityProbes(repoDir);
  const docs = runDocsDriftProbes(repoDir);
  return [...http, ...quality, ...universalTests, ...docs, ...ghIssues, ...sonarCloudIssues];
}

export interface SonarCloudGateSummary {
  readonly projectKey: string;
  readonly qualityGateStatus: string;
  readonly bugs: number;
  readonly vulnerabilities: number;
  readonly codeSmells: number;
  readonly securityHotspots: number;
}

/** Query live SonarQube Cloud Quality Gate & code health measures for the project. */
export async function fetchSonarCloudGateSummary(params: {
  hostUrl?: string;
  token?: string;
  projectKey?: string;
}): Promise<SonarCloudGateSummary | null> {
  if (!params.projectKey) {
    return null;
  }
  let host = params.hostUrl ?? "https://sonarcloud.io";
  while (host.endsWith("/")) {
    host = host.slice(0, -1);
  }
  const headers: Record<string, string> = {};
  if (params.token) {
    headers.Authorization = `Basic ${Buffer.from(`${params.token}:`).toString("base64")}`;
  }

  try {
    const qgRes = await fetch(
      `${host}/api/qualitygates/project_status?projectKey=${encodeURIComponent(params.projectKey)}`,
      { headers }
    );
    const measuresRes = await fetch(
      `${host}/api/measures/component?component=${encodeURIComponent(params.projectKey)}&metricKeys=bugs,vulnerabilities,code_smells,security_hotspots`,
      { headers }
    );
    if (!qgRes.ok || !measuresRes.ok) {
      return null;
    }
    const qgJson = (await qgRes.json()) as { projectStatus?: { status?: string } };
    const mJson = (await measuresRes.json()) as {
      component?: { measures?: Array<{ metric: string; value: string }> };
    };
    const byMetric = new Map((mJson.component?.measures ?? []).map((m) => [m.metric, Number(m.value)]));
    return {
      projectKey: params.projectKey,
      qualityGateStatus: qgJson.projectStatus?.status ?? "UNKNOWN",
      bugs: byMetric.get("bugs") ?? 0,
      vulnerabilities: byMetric.get("vulnerabilities") ?? 0,
      codeSmells: byMetric.get("code_smells") ?? 0,
      securityHotspots: byMetric.get("security_hotspots") ?? 0
    };
  } catch {
    return null;
  }
}
