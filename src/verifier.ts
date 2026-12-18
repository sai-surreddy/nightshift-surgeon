import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { NightShiftConfig } from "./config.js";
import { commitWorktreeChanges, getWorktreeDiff } from "./git-bisect.js";
import { runProbeById, runStaticQualityProbes } from "./probes.js";
import type { TaskRecord } from "./state-store.js";

const execFileAsync = promisify(execFile);

export interface VerificationResult {
  readonly passed: boolean;
  readonly testsPassed: boolean;
  readonly probePassed: boolean;
  readonly qualityPassed: boolean;
  readonly blastRadiusOk: boolean;
  readonly changedFiles: readonly string[];
  readonly diff: string;
  readonly failureReason?: string;
  readonly prUrl?: string;
}

const ALLOWED_PATH_PREFIXES = ["src/", "tests/", "docs/", "README.md"];

function isAllowedTargetPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return ALLOWED_PATH_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(prefix));
}

async function runUnitTests(worktreePath: string): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--test", "tests/*.test.ts"],
      { cwd: worktreePath, timeout: 30_000 }
    );
    return { ok: true, output: `${stdout}\n${stderr}`.trim() };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message ?? ""}`.trim()
    };
  }
}

async function openDraftPullRequest(
  config: NightShiftConfig,
  task: TaskRecord,
  worktreePath: string
): Promise<string> {
  if (!task.branchName) {
    throw new Error("Missing branchName for PR creation");
  }

  const prTitle = `[NightShift] ${task.title}`;
  const prBody = [
    `## NightShift Surgeon Autonomous Fix`,
    `- **Task ID:** \`${task.id}\``,
    `- **Type:** \`${task.kind}\``,
    task.culpritCommit
      ? `- **Culprit Commit (\`git bisect\`):** \`${task.culpritCommit.slice(0, 7)}\` — ${task.culpritSubject ?? ""}`
      : `- **Scope:** SonarQube / Code-Health Gate`,
    `- **Verification:** Unit tests passed, live HTTP/static probe passed, blast-radius check passed.`,
    ``,
    `> Staged automatically on branch \`${task.branchName}\` while keeping \`main\` untouched.`
  ].join("\n");

  if (config.githubToken && config.githubOwner && config.githubRepo) {
    const basicAuth = Buffer.from(`x-access-token:${config.githubToken}`).toString("base64");
    await execFileAsync(
      "git",
      [
        "-c",
        `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basicAuth}`,
        "push",
        "--force-with-lease",
        "-u",
        "origin",
        task.branchName
      ],
      { cwd: worktreePath }
    );
    const prEndpoint = `https://api.github.com/repos/${config.githubOwner}/${config.githubRepo}/pulls`;
    const ghHeaders = {
      Authorization: `Bearer ${config.githubToken}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "nightshift-surgeon"
    };
    const res = await fetch(prEndpoint, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({
        title: prTitle,
        head: task.branchName,
        base: "main",
        body: prBody,
        draft: true
      })
    });
    if (res.ok) {
      const json = (await res.json()) as { html_url?: string };
      if (json.html_url) {
        return json.html_url;
      }
    } else if (res.status === 422) {
      const listRes = await fetch(
        `${prEndpoint}?head=${encodeURIComponent(`${config.githubOwner}:${task.branchName}`)}&state=open`,
        { headers: ghHeaders }
      );
      if (listRes.ok) {
        const list = (await listRes.json()) as Array<{ html_url?: string }>;
        if (list[0]?.html_url) {
          return list[0].html_url;
        }
      }
    }
  }

  const stagedDir = path.join(config.runsDir, "staged-prs");
  mkdirSync(stagedDir, { recursive: true });
  const stagedPath = path.join(stagedDir, `${task.id}.md`);
  writeFileSync(stagedPath, `# ${prTitle}\n\n${prBody}\n`, "utf8");
  return `local-branch://${task.branchName}`;
}

/**
 * Deterministic Gatekeeper: verifies unit tests, live HTTP / static probes,
 * blast-radius guardrails, commits on the isolated branch, and stages a Draft PR.
 */
export async function verifyAndStageTask(
  config: NightShiftConfig,
  task: TaskRecord,
  worktreePath: string
): Promise<VerificationResult> {
  const { files: changedFiles, diff } = await getWorktreeDiff(worktreePath);
  const blastRadiusOk =
    changedFiles.length > 0 &&
    changedFiles.length <= 5 &&
    changedFiles.every((f) => isAllowedTargetPath(f));

  if (!blastRadiusOk) {
    return {
      passed: false,
      testsPassed: false,
      probePassed: false,
      qualityPassed: false,
      blastRadiusOk: false,
      changedFiles,
      diff,
      failureReason:
        changedFiles.length === 0
          ? "No files were modified by Surgeon"
          : `Blast-radius policy violation on files: ${changedFiles.join(", ")}`
    };
  }

  const testRun = await runUnitTests(worktreePath);
  const probe = await runProbeById(worktreePath, task.probeId);
  const normalizedChanged = new Set(changedFiles.map((f) => f.replace(/\\/g, "/")));
  const qualityChecks = runStaticQualityProbes(worktreePath).filter(
    (q) => task.kind === "sonar" || normalizedChanged.has(q.targetFile)
  );
  const failedQuality = qualityChecks.filter((q) => !q.passed);
  const qualityPassed = failedQuality.length === 0;

  const passed = testRun.ok && probe.passed && qualityPassed;
  if (!passed) {
    const reasons: string[] = [];
    if (!testRun.ok) {
      reasons.push(`Unit tests failed:\n${testRun.output.slice(0, 1200)}`);
    }
    if (!probe.passed) {
      reasons.push(`Probe failed: ${probe.summary}`);
    }
    if (!qualityPassed) {
      reasons.push(`Quality checks failed: ${failedQuality.map((q) => q.summary).join("; ")}`);
    }
    return {
      passed: false,
      testsPassed: testRun.ok,
      probePassed: probe.passed,
      qualityPassed,
      blastRadiusOk,
      changedFiles,
      diff,
      failureReason: reasons.join("\n\n")
    };
  }

  await commitWorktreeChanges(worktreePath, `fix(nightshift): ${task.title}`);
  const finalDiff = await getWorktreeDiff(worktreePath);
  const prUrl = await openDraftPullRequest(config, task, worktreePath);

  return {
    passed: true,
    testsPassed: true,
    probePassed: true,
    qualityPassed: true,
    blastRadiusOk: true,
    changedFiles: finalDiff.files.length > 0 ? finalDiff.files : changedFiles,
    diff: finalDiff.diff || diff,
    prUrl
  };
}
