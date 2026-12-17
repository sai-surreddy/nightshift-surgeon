import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { runProbeById } from "./probes.js";

const execFileAsync = promisify(execFile);

export interface BisectStep {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly passed: boolean;
}

export interface BisectResult {
  readonly culpritCommit: string;
  readonly culpritSubject: string;
  readonly culpritDiff: string;
  readonly steps: readonly BisectStep[];
}

async function runGit(repoDir: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd: repoDir,
    maxBuffer: 8 * 1024 * 1024
  });
  return stdout.trim();
}

async function safeRemoveWorktree(repoDir: string, worktreeDir: string): Promise<void> {
  if (!existsSync(worktreeDir)) {
    return;
  }
  try {
    await runGit(repoDir, ["worktree", "remove", "--force", worktreeDir]);
  } catch {
    rmSync(worktreeDir, { recursive: true, force: true });
    await runGit(repoDir, ["worktree", "prune"]);
  }
}

/**
 * Perform deterministic binary search across commits (good baseline -> HEAD) in an isolated
 * temporary worktree to pinpoint the exact commit that introduced the regression.
 */
export async function runAutomatedGitBisect(
  targetRepoDir: string,
  worktreesDir: string,
  taskId: string,
  probeId: string
): Promise<BisectResult> {
  mkdirSync(worktreesDir, { recursive: true });
  const bisectDir = path.join(worktreesDir, `_bisect_${taskId}`);
  await safeRemoveWorktree(targetRepoDir, bisectDir);

  const commitsRaw = await runGit(targetRepoDir, ["rev-list", "--reverse", "HEAD"]);
  const commits = commitsRaw.split(/\r?\n/).filter(Boolean);
  if (commits.length === 0) {
    throw new Error(`No commits found in ${targetRepoDir}`);
  }

  await runGit(targetRepoDir, ["worktree", "add", "--detach", bisectDir, "HEAD"]);
  const steps: BisectStep[] = [];

  try {
    let low = 0;
    let high = commits.length - 1;
    let firstBadIdx = high;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const sha = commits[mid];
      await runGit(bisectDir, ["checkout", "--detach", sha]);
      const subject = await runGit(bisectDir, ["log", "-1", "--format=%s", sha]);
      const probe = await runProbeById(bisectDir, probeId);

      steps.push({
        sha,
        shortSha: sha.slice(0, 7),
        subject,
        passed: probe.passed
      });

      if (probe.passed) {
        low = mid + 1;
      } else {
        firstBadIdx = mid;
        high = mid - 1;
      }
    }

    const culpritCommit = commits[firstBadIdx];
    const culpritSubject = await runGit(targetRepoDir, ["log", "-1", "--format=%s", culpritCommit]);
    const culpritDiff = await runGit(targetRepoDir, ["show", "--stat", "--patch", culpritCommit]);

    return {
      culpritCommit,
      culpritSubject,
      culpritDiff: culpritDiff.slice(0, 6000),
      steps
    };
  } finally {
    await safeRemoveWorktree(targetRepoDir, bisectDir);
  }
}

/**
 * Create or reuse an isolated worker `git worktree` and branch (`nightshift/<taskId>`)
 * so crash recovery resumes cleanly without duplicating branches or polluting `main`.
 */
export async function ensureTaskWorktree(
  targetRepoDir: string,
  worktreesDir: string,
  taskId: string
): Promise<{ branchName: string; worktreePath: string }> {
  mkdirSync(worktreesDir, { recursive: true });
  await runGit(targetRepoDir, ["worktree", "prune"]);
  const branchName = `nightshift/${taskId}`;
  const worktreePath = path.join(worktreesDir, taskId);

  if (existsSync(worktreePath)) {
    try {
      const branch = await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch === branchName) {
        return { branchName, worktreePath };
      }
    } catch {
      await safeRemoveWorktree(targetRepoDir, worktreePath);
    }
  }

  let branchExists = false;
  try {
    await runGit(targetRepoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (branchExists) {
    await runGit(targetRepoDir, ["worktree", "add", "--force", worktreePath, branchName]);
  } else {
    await runGit(targetRepoDir, ["worktree", "add", "-b", branchName, worktreePath, "main"]);
  }

  return { branchName, worktreePath };
}

export async function getWorktreeDiff(worktreePath: string): Promise<{ files: string[]; diff: string }> {
  const unstagedFilesRaw = await runGit(worktreePath, ["diff", "--name-only"]);
  const stagedFilesRaw = await runGit(worktreePath, ["diff", "--cached", "--name-only"]);
  const untrackedFilesRaw = await runGit(worktreePath, ["ls-files", "--others", "--exclude-standard"]);
  const committedFilesRaw = await runGit(worktreePath, ["diff", "--name-only", "main..HEAD"]);
  const files = [
    ...new Set(
      [unstagedFilesRaw, stagedFilesRaw, untrackedFilesRaw, committedFilesRaw]
        .flatMap((chunk) => chunk.split(/\r?\n/))
        .map((line) => line.trim())
        .filter(Boolean)
    )
  ];
  const unstaged = await runGit(worktreePath, ["diff", "--patch"]);
  const committed = await runGit(worktreePath, ["diff", "main..HEAD", "--patch"]);
  const diff = [committed, unstaged].filter(Boolean).join("\n").slice(0, 8000);
  return { files, diff };
}

export async function commitWorktreeChanges(worktreePath: string, message: string): Promise<string | null> {
  const status = await runGit(worktreePath, ["status", "--porcelain"]);
  if (!status) {
    return null;
  }
  await runGit(worktreePath, ["add", "-A"]);
  await runGit(worktreePath, ["commit", "-m", message]);
  return runGit(worktreePath, ["rev-parse", "HEAD"]);
}

export async function resetWorktreeChanges(worktreePath: string): Promise<void> {
  await runGit(worktreePath, ["reset", "--hard", "HEAD"]);
  await runGit(worktreePath, ["clean", "-fd"]);
}
