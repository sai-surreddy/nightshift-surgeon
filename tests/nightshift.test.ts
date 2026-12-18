import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureTaskWorktree, getWorktreeDiff, resetWorktreeChanges, runAutomatedGitBisect } from "../src/git-bisect.js";
import { redactSecrets } from "../src/logger.js";
import { NightShiftMemory } from "../src/memory-store.js";
import { generateMorningReports } from "../src/morning-report.js";
import { runAllProbes, runDocsDriftProbes } from "../src/probes.js";
import { ShiftStateStore } from "../src/state-store.js";
import { parseTirionResultFile } from "../src/tirion-surgeon.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("NightShift Surgeon core guarantees", () => {
  it("redacts API keys and bearer tokens before logging", () => {
    const fakeKey = ["nvapi", "test_redaction_token_123456"].join("-");
    const fakeAuth = `${"Bea"}rer ${"fake_token_value_123456"}`;
    const sample = `Using ${fakeKey} and ${fakeAuth}`;
    const clean = redactSecrets(sample);
    expect(clean).not.toContain("nvapi-");
    expect(clean).not.toContain("fake_token_value_123456");
    expect(clean).toContain("[REDACTED]");
  });

  it("resumes interrupted tasks from SQLite checkpoint on pull-the-plug restart", () => {
    const dir = createTempDir("nightshift-state-");
    const store1 = new ShiftStateStore(dir);
    const { shift: s1, resumed: r1 } = store1.startOrResumeShift("shift-test-1");
    expect(r1).toBe(false);

    store1.upsertQueuedTask({
      id: "reg-1",
      shiftId: s1.id,
      kind: "regression",
      title: "Fix promo clamp",
      probeId: "reg-promo-flat500-clamp",
      targetFile: "src/invoice.ts",
      beforeSummary: "Discount exceeded subtotal"
    });
    store1.checkpointTask("reg-1", {
      status: "PATCHED",
      branchName: "nightshift/reg-1",
      worktreePath: path.join(dir, "wt-reg-1"),
      attempts: 1
    });
    store1.close();

    // Simulate process crash and restart
    const store2 = new ShiftStateStore(dir);
    const { shift: s2, resumed: r2 } = store2.startOrResumeShift("shift-test-2");
    expect(r2).toBe(true);
    expect(s2.id).toBe("shift-test-1");
    expect(s2.crashRecoveries).toBe(1);

    const resumable = store2.listResumableTasks(s2.id);
    expect(resumable).toHaveLength(1);
    expect(resumable[0].status).toBe("PATCHED");
    expect(resumable[0].branchName).toBe("nightshift/reg-1");
    store2.close();
  });

  it("detects target repo regressions and locates exact culprit commit via git bisect", async () => {
    const targetRepo = path.resolve(process.cwd(), "..", "pulsepay-target");
    if (!existsSync(targetRepo)) {
      return;
    }

    const probes = await runAllProbes(targetRepo);
    const failing = probes.filter((p) => !p.passed);
    expect(failing.length).toBeGreaterThanOrEqual(3);

    const worktreesDir = createTempDir("nightshift-bisect-");
    const bisect = await runAutomatedGitBisect(
      targetRepo,
      worktreesDir,
      "test-tax-bisect",
      "reg-invoice-tax-rounding"
    );
    expect(bisect.culpritSubject).toContain("floor rounding");
    expect(bisect.steps.length).toBeGreaterThanOrEqual(2);
  });

  it("renders standalone HTML and Markdown morning reports", () => {
    const dir = createTempDir("nightshift-report-");
    const store = new ShiftStateStore(dir);
    const { shift } = store.startOrResumeShift("shift-demo");
    store.upsertQueuedTask({
      id: "reg-promo-flat500-clamp",
      shiftId: shift.id,
      kind: "regression",
      title: "FLAT500 promo discount exceeds small order subtotal",
      probeId: "reg-promo-flat500-clamp",
      targetFile: "src/invoice.ts",
      beforeSummary: "Discount exceeded 300"
    });
    store.checkpointTask("reg-promo-flat500-clamp", {
      status: "PR_OPENED",
      culpritCommit: "d46a6c5abcdef",
      culpritSubject: "perf: simplify flat promo discount branch",
      branchName: "nightshift/reg-promo-flat500-clamp",
      afterSummary: "Verified HTTP 200",
      prUrl: "local-branch://nightshift/reg-promo-flat500-clamp"
    });

    const { htmlPath, mdPath } = generateMorningReports({
      runsDir: dir,
      shift: store.getShift(shift.id)!,
      tasks: store.listTasks(shift.id),
      telemetry: store.listModelTelemetry(shift.id),
      events: store.listEvents(shift.id),
      executiveSummary: "1/1 regressions healed cleanly overnight."
    });

    const html = readFileSync(htmlPath, "utf8");
    const md = readFileSync(mdPath, "utf8");
    expect(html).toContain("06:30 AM Flight Deck");
    expect(html).toContain("d46a6c5");
    expect(md).toContain("NightShift Surgeon");
    store.close();
  });

  it("preserves exact relative file paths in getWorktreeDiff without trimming leading chars", async () => {
    const targetRepo = path.resolve(process.cwd(), "..", "pulsepay-target");
    if (!existsSync(targetRepo)) {
      return;
    }
    const wtDir = createTempDir("nightshift-wt-");
    const { worktreePath } = await ensureTaskWorktree(targetRepo, wtDir, "test-diff-path");
    try {
      const targetFile = path.join(worktreePath, "src", "invoice.ts");
      const original = readFileSync(targetFile, "utf8");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(targetFile, `${original}\n// test comment\n`, "utf8");
      const { files } = await getWorktreeDiff(worktreePath);
      expect(files).toContain("src/invoice.ts");
    } finally {
      await resetWorktreeChanges(worktreePath);
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["worktree", "remove", "--force", worktreePath], { cwd: targetRepo });
      execFileSync("git", ["branch", "-D", "nightshift/test-diff-path"], { cwd: targetRepo });
    }
  });

  it("persists and recalls repair lessons with @future-agi/omega-memory", async () => {
    const dir = createTempDir("nightshift-mem-");
    const mem = new NightShiftMemory(dir, "pulsepay-target");
    await mem.recordLesson({
      kind: "procedural",
      taskId: "sonar-redos-webhook",
      targetFile: "src/webhook.ts",
      content: "Avoid nested quantifiers like ([a-f0-9]+)+ to pass Sonar S5852.",
      tags: ["sonar", "redos"]
    });
    const recalled = await mem.recallLessons("webhook redos Sonar");
    expect(recalled.length).toBeGreaterThanOrEqual(1);
    expect(recalled[0].content).toContain("Sonar S5852");
  });

  it("detects undocumented API routes via universal docs-drift scanner", () => {
    const dir = createTempDir("nightshift-docs-");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(
      path.join(dir, "src", "server.ts"),
      'if (req.method === "POST" && url === "/api/refunds/create") {}',
      "utf8"
    );
    writeFileSync(path.join(dir, "README.md"), "# Demo\n- GET /health\n", "utf8");
    const drift = runDocsDriftProbes(dir);
    expect(drift).toHaveLength(1);
    expect(drift[0].kind).toBe("docs");
    expect(drift[0].title).toContain("/api/refunds/create");
  });

  it("parses input, cached, and tool telemetry from Tirion result JSON", () => {
    const dir = createTempDir("nightshift-tirion-");
    const file = path.join(dir, "result.json");
    writeFileSync(
      file,
      JSON.stringify({
        session_id: "sess_abc123",
        model_steps: 4,
        final_text: "Patched cleanly.",
        tools: { calls: 5, successes: 5 },
        usage: { turn: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500 } }
      }),
      "utf8"
    );
    const stats = parseTirionResultFile(file);
    expect(stats?.sessionId).toBe("sess_abc123");
    expect(stats?.inputTokens).toBe(10000);
    expect(stats?.cachedInputTokens).toBe(8000);
    expect(stats?.toolCalls).toBe(5);
  });
});
