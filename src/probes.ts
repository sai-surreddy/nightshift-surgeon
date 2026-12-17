import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export interface ProbeCheckResult {
  readonly probeId: string;
  readonly kind: "regression" | "sonar" | "docs";
  readonly title: string;
  readonly targetFile: string;
  readonly passed: boolean;
  readonly summary: string;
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
      // 1999 * 825 / 10000 = 164.9175 -> should round to 165, total = 2164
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
    if (!probeIdFilter || probeIdFilter === probeId || file === "webhook.ts") {
      if (file === "webhook.ts" || redosMatch) {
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
  }

  if (probeIdFilter) {
    return results.filter((r) => r.probeId === probeIdFilter);
  }
  return results;
}

/** Execute any probe (live HTTP regression or static Sonar quality probe). */
export async function runProbeById(repoDir: string, probeId: string): Promise<ProbeCheckResult> {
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
      summary: "No matching quality violation found"
    };
  }
  const httpResults = await runLiveHttpProbes(repoDir, probeId);
  if (httpResults.length === 0) {
    throw new Error(`Unknown probeId: ${probeId}`);
  }
  return httpResults[0];
}

/** Run all Scout probes across the target repository. */
export async function runAllProbes(repoDir: string): Promise<ProbeCheckResult[]> {
  const http = await runLiveHttpProbes(repoDir);
  const quality = runStaticQualityProbes(repoDir);
  return [...http, ...quality];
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
