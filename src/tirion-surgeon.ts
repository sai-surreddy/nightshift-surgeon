import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createSandbox } from "@future-agi/omega-core";
import {
  FileSubagentSessionStore,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentSessionRecord
} from "@future-agi/omega-core/subagents";
import type { NightShiftConfig } from "./config.js";
import type { ShiftLogger } from "./logger.js";
import type { ShiftStateStore, TaskRecord } from "./state-store.js";

export interface TirionSurgeryInput {
  readonly config: NightShiftConfig;
  readonly logger: ShiftLogger;
  readonly store: ShiftStateStore;
  readonly shiftId: string;
  readonly task: TaskRecord;
  readonly worktreePath: string;
  readonly retryFeedback?: string;
}

export interface TirionSurgeryOutcome {
  readonly ok: boolean;
  readonly modelUsed: string;
  readonly omegaSubagentSessionId: string;
  readonly resultSummary: string;
  readonly error?: string;
}

function buildSurgeryPrompt(task: TaskRecord, retryFeedback?: string): string {
  const parts: string[] = [
    `You are NightShift Surgeon operating autonomously inside an isolated git worktree.`,
    `Task ID: ${task.id}`,
    `Kind: ${task.kind}`,
    `Title: ${task.title}`,
    `Target file: ${task.targetFile}`,
    `Observed failure before fix: ${task.beforeSummary ?? "See failing probe"}`
  ];

  if (task.culpritCommit) {
    parts.push(
      `Automated git bisect pinpointed culprit commit ${task.culpritCommit.slice(0, 7)} (${task.culpritSubject ?? ""}).`,
      `Culprit commit diff:\n${task.culpritDiff ?? "(unavailable)"}`
    );
  }

  if (retryFeedback) {
    parts.push(`Previous verification attempt failed with:\n${retryFeedback}\nFix the root cause cleanly.`);
  }

  parts.push(
    `Instructions:`,
    `1. Inspect ${task.targetFile} and existing tests in tests/.`,
    `2. Add or update a unit/integration test in tests/ that explicitly reproduces and guards against this issue.`,
    `3. Apply the minimal, clean TypeScript fix in src/ so all tests pass and SonarQube rules are satisfied (no nested-quantifier ReDoS regexes, shallow nesting, no unused variables, zero hardcoded secrets).`,
    `4. Run \`node --test tests/*.test.ts\` in this workspace to confirm every test passes before finishing.`,
    `5. Do NOT run git commit or git push, and do NOT touch files outside src/ and tests/.`
  );

  return parts.join("\n\n");
}

function readTirionResultSummary(resultFile: string, fallbackStdout: string): string {
  if (existsSync(resultFile)) {
    try {
      const parsed = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
      const finalMsg = parsed.final_message ?? parsed.last_message ?? parsed.summary;
      if (typeof finalMsg === "string" && finalMsg.trim()) {
        return finalMsg.trim().slice(0, 1500);
      }
    } catch {
      // Fall back to stdout preview
    }
  }
  return fallbackStdout.trim().slice(0, 1500) || "Tirion completed surgery";
}

/**
 * Invoke Sonar's Tirion coding agent headlessly inside an isolated git worktree,
 * supervised and recorded through Omega's `SubagentSupervisor` + `FileSubagentSessionStore`
 * with automatic fallback across the verified NVIDIA model chain.
 */
export async function runTirionSurgeon(input: TirionSurgeryInput): Promise<TirionSurgeryOutcome> {
  const { config, logger, store, shiftId, task, worktreePath, retryFeedback } = input;
  const subagentStorePath = path.join(config.rootDir, ".omega", "subagent-sessions.json");
  mkdirSync(path.dirname(subagentStorePath), { recursive: true });
  mkdirSync(path.join(config.runsDir, "tirion-results"), { recursive: true });

  const supervisor = new SubagentSupervisor({
    store: new FileSubagentSessionStore(subagentStorePath),
    supervisorId: `nightshift-${shiftId}`
  });

  const modelCandidates = [...new Set([config.primaryModel, ...config.backupModels, config.fastModel])];
  const prompt = buildSurgeryPrompt(task, retryFeedback);

  try {
    for (let idx = 0; idx < modelCandidates.length; idx += 1) {
      const model = modelCandidates[idx];
      const resultFile = path.join(config.runsDir, "tirion-results", `${task.id}-try-${idx + 1}.json`);
      const started = Date.now();

      logger.log("INFO", "TirionSurgeon", `Invoking Tirion via Omega SubagentSupervisor`, {
        taskId: task.id,
        model,
        worktreePath
      });

      const profile = createShellSubagentProfile({
        id: "tirion-surgeon",
        name: "Tirion Code Surgeon",
        runtime: "code-agent",
        command: config.tirionExecutable,
        args: [
          "--cd",
          worktreePath,
          "--build-provider-profile",
          "openai_compatible",
          "--build-base-model",
          model,
          "--mode",
          "build",
          "--prompt-permission-mode",
          "allow-and-record",
          "--allow-network",
          "--timeout",
          "300",
          "--result-file",
          resultFile,
          "--prompt",
          prompt
        ],
        cwd: worktreePath,
        timeoutMs: 315_000,
        description: "Headless Sonar Tirion coding agent supervised by Omega"
      });

      const sandbox = createSandbox({
        mode: "local",
        root: worktreePath,
        network: "full",
        inheritEnv: true,
        timeoutMs: 315_000
      });

      const session = await supervisor.start({
        task: `Heal ${task.id} (${task.title}) in ${worktreePath}`,
        profile,
        sandbox,
        env: {
          NVIDIA_API_KEY: config.nvidiaApiKey
        },
        parent: {
          runId: shiftId,
          agentId: "surgeon"
        }
      });

      const settled: SubagentSessionRecord = await supervisor.wait(session.id);
      const latencyMs = Date.now() - started;

      if (settled.status === "succeeded" && settled.result?.exitCode === 0) {
        const summary = readTirionResultSummary(resultFile, settled.result.stdout);
        store.recordModelTelemetry({
          shiftId,
          taskId: task.id,
          agent: "TirionSurgeon",
          model,
          latencyMs,
          status: "OK",
          note: `Omega subagent session ${settled.id}`
        });
        logger.log("INFO", "TirionSurgeon", `Tirion surgery succeeded`, {
          taskId: task.id,
          model,
          omegaSubagentSessionId: settled.id,
          durationMs: latencyMs
        });
        return {
          ok: true,
          modelUsed: model,
          omegaSubagentSessionId: settled.id,
          resultSummary: summary
        };
      }

      const stderr = settled.result?.stderr ?? settled.error ?? "Tirion run failed";
      const nextModel = modelCandidates[idx + 1];
      logger.log("WARN", "TirionSurgeon", `Tirion attempt failed; ${nextModel ? "falling back" : "no backups left"}`, {
        taskId: task.id,
        model,
        nextModel,
        exitCode: settled.result?.exitCode,
        error: stderr.slice(0, 400)
      });

      store.recordModelTelemetry({
        shiftId,
        taskId: task.id,
        agent: "TirionSurgeon",
        model,
        fallbackFrom: idx > 0 ? modelCandidates[idx - 1] : undefined,
        latencyMs,
        status: nextModel ? "FALLBACK" : "ERROR",
        note: stderr.slice(0, 300)
      });
    }

    return {
      ok: false,
      modelUsed: modelCandidates[modelCandidates.length - 1] ?? config.primaryModel,
      omegaSubagentSessionId: "none",
      resultSummary: "",
      error: "All Tirion model candidates failed for this task"
    };
  } finally {
    supervisor.dispose();
  }
}
