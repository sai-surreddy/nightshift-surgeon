import path from "node:path";
import { createNightShiftSociety } from "./agents.js";
import { loadConfig, type NightShiftConfig } from "./config.js";
import {
  ensureTaskWorktree,
  resetWorktreeChanges,
  runAutomatedGitBisect
} from "./git-bisect.js";
import { ShiftLogger } from "./logger.js";
import { NightShiftMemory } from "./memory-store.js";
import { generateMorningReports } from "./morning-report.js";
import { fetchSonarCloudGateSummary, runAllProbes } from "./probes.js";
import { ShiftStateStore, type TaskRecord } from "./state-store.js";
import { runTirionSurgeon } from "./tirion-surgeon.js";
import { verifyAndStageTask } from "./verifier.js";

export interface CliArgs {
  readonly command: "start" | "once" | "resume" | "report" | "status";
  readonly hours?: number;
  readonly intervalSeconds?: number;
  readonly maxTasks?: number;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const cmd = (argv[0] ?? "once") as CliArgs["command"];
  let hours: number | undefined;
  let intervalSeconds: number | undefined;
  let maxTasks: number | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--hours" && argv[i + 1]) {
      hours = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--interval-sec" && argv[i + 1]) {
      intervalSeconds = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--max-tasks" && argv[i + 1]) {
      maxTasks = Number(argv[i + 1]);
      i += 1;
    }
  }

  return { command: cmd, hours, intervalSeconds, maxTasks };
}

async function processSingleTask(params: {
  config: NightShiftConfig;
  logger: ShiftLogger;
  store: ShiftStateStore;
  memory: NightShiftMemory;
  society: ReturnType<typeof createNightShiftSociety>;
  shiftId: string;
  task: TaskRecord;
}): Promise<void> {
  const { config, logger, store, memory, society, shiftId } = params;
  let task = params.task;

  logger.log("INFO", "Orchestrator", `Processing task from phase ${task.status}`, {
    taskId: task.id,
    kind: task.kind
  });

  if (task.status === "QUEUED") {
    if (task.kind === "regression") {
      logger.log("INFO", "Detective", `Running automated git bisect`, { taskId: task.id, probeId: task.probeId });
      const bisect = await runAutomatedGitBisect(
        config.targetRepoDir,
        config.worktreesDir,
        task.id,
        task.probeId
      );
      task = store.checkpointTask(task.id, {
        status: "BISECTED",
        culpritCommit: bisect.culpritCommit,
        culpritSubject: bisect.culpritSubject,
        culpritDiff: bisect.culpritDiff,
        bisectStepsJson: JSON.stringify(bisect.steps)
      });
      const rootCause = await society.analyzeBisectRootCause(task);
      logger.log("INFO", "Detective", `Pinpointed culprit commit ${bisect.culpritCommit.slice(0, 7)}`, {
        taskId: task.id,
        rootCause
      });
    } else {
      task = store.checkpointTask(task.id, { status: "BISECTED" });
    }
  }

  const { branchName, worktreePath } = await ensureTaskWorktree(
    config.targetRepoDir,
    config.worktreesDir,
    task.id
  );
  task = store.checkpointTask(task.id, { branchName, worktreePath });

  if (task.status === "BISECTED" || task.status === "TEST_WRITTEN") {
    let feedback: string | undefined;
    const maxAttempts = 2;
    const recalled = await memory.recallLessons(`${task.title} ${task.targetFile} ${task.kind}`);
    const learnedLessons = recalled.map((r) => r.content);

    for (let attempt = task.attempts + 1; attempt <= maxAttempts; attempt += 1) {
      task = store.checkpointTask(task.id, { attempts: attempt });
      const surgery = await runTirionSurgeon({
        config,
        logger,
        store,
        shiftId,
        task,
        worktreePath,
        retryFeedback: feedback,
        learnedLessons
      });

      if (!surgery.ok) {
        task = store.checkpointTask(task.id, {
          lastError: surgery.error ?? "Tirion surgery failed"
        });
        feedback = surgery.error;
        continue;
      }

      const telemetryMeta = JSON.stringify({
        omegaSubagentSessionId: surgery.omegaSubagentSessionId,
        tirionSessionId: surgery.stats?.sessionId ?? null,
        inputTokens: surgery.stats?.inputTokens ?? 0,
        outputTokens: surgery.stats?.outputTokens ?? 0,
        cachedInputTokens: surgery.stats?.cachedInputTokens ?? 0,
        toolCalls: surgery.stats?.toolCalls ?? 0,
        modelUsed: surgery.modelUsed
      });

      task = store.checkpointTask(task.id, {
        status: "PATCHED",
        sourceMetadata: telemetryMeta
      });
      const verification = await verifyAndStageTask(config, task, worktreePath);

      if (verification.passed) {
        store.checkpointTask(task.id, {
          status: "PR_OPENED",
          afterSummary: `Verified (${verification.changedFiles.join(", ")}). Tests, live probe & quality gate passed via ${surgery.modelUsed}.`,
          patchDiff: verification.diff,
          prUrl: verification.prUrl ?? `local-branch://${branchName}`,
          lastError: null
        });
        await memory.recordLesson({
          kind: "procedural",
          taskId: task.id,
          targetFile: task.targetFile,
          content: `Resolved ${task.kind} in ${verification.changedFiles.join(", ")} using ${surgery.modelUsed} (${surgery.stats?.toolCalls ?? 0} tool calls).`,
          tags: [task.kind, "verified"]
        });
        logger.log("INFO", "Gatekeeper", `Task verified and staged`, {
          taskId: task.id,
          branchName,
          prUrl: verification.prUrl
        });
        return;
      }

      feedback = verification.failureReason;
      await memory.recordLesson({
        kind: "episodic",
        taskId: task.id,
        targetFile: task.targetFile,
        content: `Verification rejected attempt ${attempt}: ${(feedback ?? "").slice(0, 200)}`,
        tags: [task.kind, "verification-failure"]
      });
      logger.log("WARN", "Gatekeeper", `Verification failed; preparing retry`, {
        taskId: task.id,
        attempt,
        reason: feedback?.slice(0, 300)
      });
      await resetWorktreeChanges(worktreePath);
      task = store.checkpointTask(task.id, {
        status: "BISECTED",
        lastError: feedback ?? "Verification failed"
      });
    }

    store.checkpointTask(task.id, {
      status: "NEEDS_HUMAN",
      afterSummary: "Exceeded automated repair attempts; branch safely rolled back.",
      lastError: feedback ?? "Manual review required"
    });
    logger.log("WARN", "Gatekeeper", `Task escalated to NEEDS_HUMAN`, { taskId: task.id });
    return;
  }

  if (task.status === "PATCHED") {
    logger.log("RECOVERY", "Gatekeeper", `Resuming interrupted verification after crash`, { taskId: task.id });
    const verification = await verifyAndStageTask(config, task, worktreePath);
    if (verification.passed) {
      store.checkpointTask(task.id, {
        status: "PR_OPENED",
        afterSummary: `Resumed after crash and passed all checks (${verification.changedFiles.join(", ")}).`,
        patchDiff: verification.diff,
        prUrl: verification.prUrl ?? `local-branch://${branchName}`,
        lastError: null
      });
    } else {
      await resetWorktreeChanges(worktreePath);
      store.checkpointTask(task.id, {
        status: "NEEDS_HUMAN",
        lastError: verification.failureReason ?? "Verification failed on crash resume"
      });
    }
  }
}

async function runScoutSweep(params: {
  config: NightShiftConfig;
  logger: ShiftLogger;
  store: ShiftStateStore;
  shiftId: string;
}): Promise<number> {
  const { config, logger, store, shiftId } = params;
  const probes = await runAllProbes(config.targetRepoDir, config);
  let queuedNew = 0;

  for (const probe of probes) {
    if (!probe.passed) {
      const existing = store.getTask(probe.probeId);
      if (!existing) {
        store.upsertQueuedTask({
          id: probe.probeId,
          shiftId,
          kind: probe.kind,
          title: probe.title,
          probeId: probe.probeId,
          targetFile: probe.targetFile,
          beforeSummary: probe.summary,
          sourceMetadata: probe.sourceMetadata
        });
        queuedNew += 1;
      }
    }
  }

  store.incrementSweeps(shiftId);
  logger.log("INFO", "Scout", `Sweep completed`, {
    probesChecked: probes.length,
    failingProbes: probes.filter((p) => !p.passed).length,
    newlyQueued: queuedNew
  });
  return queuedNew;
}

async function writeReports(params: {
  config: NightShiftConfig;
  store: ShiftStateStore;
  memory: NightShiftMemory;
  society: ReturnType<typeof createNightShiftSociety>;
  shiftId: string;
  logger: ShiftLogger;
}): Promise<void> {
  const shift = params.store.getShift(params.shiftId);
  if (!shift) {
    return;
  }
  const tasks = params.store.listTasks(params.shiftId);
  const telemetry = params.store.listModelTelemetry(params.shiftId);
  const events = params.store.listEvents(params.shiftId);
  const memoryRecords = await params.memory.listLessons();
  const executiveSummary = await params.society.synthesizeMorningExecutiveNote(
    params.shiftId,
    tasks,
    shift.crashRecoveries
  );
  const sonarGate = await fetchSonarCloudGateSummary({
    hostUrl: params.config.sonarHostUrl,
    token: params.config.sonarToken,
    projectKey: params.config.sonarProjectKey
  });
  const { htmlPath, mdPath } = generateMorningReports({
    rootDir: params.config.rootDir,
    runsDir: params.config.runsDir,
    shift,
    tasks,
    telemetry,
    events,
    executiveSummary,
    sonarGate,
    learnedLessons: memoryRecords.map((r) => r.content)
  });
  params.logger.log("INFO", "Briefer", `Generated 06:30 AM Morning Report`, {
    htmlPath: path.basename(htmlPath),
    mdPath: path.basename(mdPath),
    memoryLessons: memoryRecords.length
  });
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const config = loadConfig();
  const logger = new ShiftLogger(config.runsDir);
  const store = new ShiftStateStore(config.runsDir);
  const memory = new NightShiftMemory(config.runsDir, config.targetRepoDir);

  try {
    if (args.command === "status") {
      const latest = store.listTasks();
      console.log(JSON.stringify({ totalTasks: latest.length, tasks: latest }, null, 2));
      return;
    }

    if (args.command === "report") {
      const latestShift = store.getLatestShift();
      if (!latestShift) {
        console.log("No shift runs recorded yet.");
        return;
      }
      const society = createNightShiftSociety({ config, logger, store, shiftId: latestShift.id });
      await writeReports({ config, store, memory, society, shiftId: latestShift.id, logger });
      return;
    }

    const generatedShiftId = `shift-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`;
    const { shift, resumed } = store.startOrResumeShift(generatedShiftId);
    const society = createNightShiftSociety({ config, logger, store, shiftId: shift.id });

    if (resumed) {
      logger.log("RECOVERY", "OmegaRuntime", `Pull-the-plug recovery activated`, {
        shiftId: shift.id,
        crashRecoveries: shift.crashRecoveries
      });
    }

    const hours = args.hours ?? config.shiftHours;
    const intervalSec = args.intervalSeconds ?? config.sweepIntervalSeconds;
    const deadlineMs = Date.now() + hours * 3600 * 1000;
    let processedCount = 0;

    do {
      await runScoutSweep({ config, logger, store, shiftId: shift.id });
      const resumable = store.listResumableTasks(shift.id);

      for (const task of resumable) {
        if (args.maxTasks && processedCount >= args.maxTasks) {
          break;
        }
        await processSingleTask({ config, logger, store, memory, society, shiftId: shift.id, task });
        processedCount += 1;
      }

      await writeReports({ config, store, memory, society, shiftId: shift.id, logger });

      if (args.command === "once" || args.command === "resume") {
        break;
      }

      if (Date.now() < deadlineMs) {
        const sleepMs = Math.min(intervalSec * 1000, Math.max(1000, deadlineMs - Date.now()));
        logger.log("INFO", "Orchestrator", `Shift sweep complete; sleeping ${Math.round(sleepMs / 1000)}s until next sweep`);
        await new Promise((r) => setTimeout(r, sleepMs));
      }
    } while (Date.now() < deadlineMs);

    if (args.command === "start" || store.listResumableTasks(shift.id).length === 0) {
      store.completeShift(shift.id);
      await writeReports({ config, store, memory, society, shiftId: shift.id, logger });
    }
  } finally {
    store.close();
  }
}

const isEntrypoint = process.argv[1]?.endsWith("shift-runner.ts") || process.argv[1]?.endsWith("shift-runner.js");
if (isEntrypoint) {
  main().catch((err) => {
    console.error("NightShift fatal error:", err);
    process.exitCode = 1;
  });
}
