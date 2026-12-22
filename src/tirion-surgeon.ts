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
  readonly learnedLessons?: readonly string[];
}

export interface TirionResultStats {
  readonly sessionId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly toolCalls: number;
  readonly toolSuccesses: number;
  readonly modelSteps: number;
  readonly finalText: string;
}

export interface TirionSurgeryOutcome {
  readonly ok: boolean;
  readonly modelUsed: string;
  readonly omegaSubagentSessionId: string;
  readonly resultSummary: string;
  readonly stats?: TirionResultStats;
  readonly error?: string;
}

function buildSurgeryPrompt(
  task: TaskRecord,
  retryFeedback?: string,
  learnedLessons?: readonly string[]
): string {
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

  if (learnedLessons && learnedLessons.length > 0) {
    parts.push(
      `Relevant lessons recalled from @future-agi/omega-memory:\n${learnedLessons.map((l) => `- ${l}`).join("\n")}`
    );
  }

  if (retryFeedback) {
    parts.push(`Previous verification attempt failed with:\n${retryFeedback}\nFix the root cause cleanly.`);
  }

  parts.push(
    `Instructions:`,
    `1. Inspect ${task.targetFile} and existing tests in tests/. When calling read_slice, pass ONLY \`path\` (optionally with \`start_line\`/\`line_count\`) — NEVER pass \`pages\` or \`symbol\` (those are rejected on code files); you can also use \`shell\` to inspect files.`,
    `2. Add or update a unit/integration test in tests/ (or update README.md if Kind is docs) to reproduce and verify this task.`,
    `3. Apply the minimal, clean TypeScript fix in src/ so all tests pass and SonarQube rules are satisfied (no nested-quantifier ReDoS regexes, shallow nesting, no unused variables, zero hardcoded secrets).`,
    `4. Run \`node --test tests/*.test.ts\` in this workspace to confirm every test passes before finishing.`,
    `5. Do NOT run git commit or git push, and do NOT touch files outside src/, tests/, docs/, or README.md.`
  );

  return parts.join("\n\n");
}

/** Parse exact token, cache-hit, and tool-call metrics from a Tirion `--result-file` JSON. */
export function parseTirionResultFile(resultFile: string, fallbackStdout = ""): TirionResultStats | undefined {
  if (!existsSync(resultFile)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
    const usage = (parsed.usage ?? {}) as Record<string, unknown>;
    const turn = (usage.turn ?? {}) as Record<string, unknown>;
    const tools = (parsed.tools ?? {}) as Record<string, unknown>;
    const rawText = parsed.final_text ?? parsed.final_message ?? parsed.last_message ?? parsed.summary;
    const finalText =
      typeof rawText === "string" && rawText.trim()
        ? rawText.trim().slice(0, 1500)
        : fallbackStdout.trim().slice(0, 1500) || "Tirion completed surgery";

    return {
      sessionId: typeof parsed.session_id === "string" ? parsed.session_id : "unknown",
      inputTokens: Number(turn.input_tokens ?? 0),
      outputTokens: Number(turn.output_tokens ?? 0),
      cachedInputTokens: Number(turn.cached_input_tokens ?? 0),
      toolCalls: Number(tools.calls ?? 0),
      toolSuccesses: Number(tools.successes ?? 0),
      modelSteps: Number(parsed.model_steps ?? 0),
      finalText
    };
  } catch {
    return undefined;
  }
}

/**
 * Invoke Sonar's Tirion coding agent headlessly inside an isolated git worktree,
 * supervised and recorded through Omega's `SubagentSupervisor` + `FileSubagentSessionStore`
 * with automatic fallback across the verified NVIDIA model chain.
 */
export async function runTirionSurgeon(input: TirionSurgeryInput): Promise<TirionSurgeryOutcome> {
  const { config, logger, store, shiftId, task, worktreePath, retryFeedback, learnedLessons } = input;
  const subagentStorePath = path.join(config.rootDir, ".omega", "subagent-sessions.json");
  mkdirSync(path.dirname(subagentStorePath), { recursive: true });
  mkdirSync(path.join(config.runsDir, "tirion-results"), { recursive: true });

  const supervisor = new SubagentSupervisor({
    store: new FileSubagentSessionStore(subagentStorePath),
    supervisorId: `nightshift-${shiftId}`
  });

  const modelCandidates = [...new Set([config.primaryModel, ...config.backupModels, config.fastModel])];
  const prompt = buildSurgeryPrompt(task, retryFeedback, learnedLessons);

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
        const stats = parseTirionResultFile(resultFile, settled.result.stdout);
        const totalTokens = stats ? stats.inputTokens + stats.outputTokens : 0;
        store.recordModelTelemetry({
          shiftId,
          taskId: task.id,
          agent: "TirionSurgeon",
          model,
          latencyMs,
          status: "OK",
          tokensUsed: totalTokens,
          note: `Omega subagent ${settled.id} | Tirion ${stats?.sessionId ?? "n/a"} | cached ${stats?.cachedInputTokens ?? 0}`
        });
        logger.log("INFO", "TirionSurgeon", `Tirion surgery succeeded`, {
          taskId: task.id,
          model,
          omegaSubagentSessionId: settled.id,
          tirionSessionId: stats?.sessionId,
          tokens: totalTokens,
          cachedTokens: stats?.cachedInputTokens ?? 0,
          durationMs: latencyMs
        });
        return {
          ok: true,
          modelUsed: model,
          omegaSubagentSessionId: settled.id,
          resultSummary: stats?.finalText ?? (settled.result.stdout.trim().slice(0, 1500) || "Tirion completed surgery"),
          stats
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
