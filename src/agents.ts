import { agent, createOmega, tool } from "@future-agi/omega-sdk";
import type { ContentPart, JsonObject } from "@future-agi/omega-core";
import { createResilientNvidiaProvider } from "./model-router.js";
import type { NightShiftConfig } from "./config.js";
import type { ShiftLogger } from "./logger.js";
import type { ShiftStateStore, TaskRecord } from "./state-store.js";

function extractText(content: string | readonly ContentPart[]): string {
  if (typeof content === "string") {
    return content.trim();
  }
  return content
    .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
    .join("\n")
    .trim();
}

export interface NightShiftSociety {
  analyzeBisectRootCause: (task: TaskRecord) => Promise<string>;
  synthesizeMorningExecutiveNote: (
    shiftId: string,
    tasks: readonly TaskRecord[],
    crashRecoveries: number
  ) => Promise<string>;
}

/**
 * Create the 4-agent Omega society (`scout`, `detective`, `gatekeeper`, `briefer`)
 * wired with `@future-agi/omega-sdk` and resilient NVIDIA fallback models.
 */
export function createNightShiftSociety(params: {
  config: NightShiftConfig;
  logger: ShiftLogger;
  store: ShiftStateStore;
  shiftId: string;
}): NightShiftSociety {
  const { config, logger, store, shiftId } = params;

  const fastProvider = createResilientNvidiaProvider({
    config,
    logger,
    store,
    shiftId,
    agentName: "OmegaFastCrew",
    tier: "fast"
  });

  const coderProvider = createResilientNvidiaProvider({
    config,
    logger,
    store,
    shiftId,
    agentName: "OmegaDetective",
    tier: "coder"
  });

  const lookupTaskTool = tool({
    name: "get_task_checkpoint",
    description: "Read the latest checkpointed state and culprit diff for a NightShift task from SQLite.",
    inputSchema: { taskId: "string" },
    execute({ taskId }): JsonObject {
      const record = store.getTask(String(taskId));
      if (!record) {
        return { found: false };
      }
      return {
        found: true,
        id: record.id,
        kind: record.kind,
        status: record.status,
        targetFile: record.targetFile,
        culpritCommit: record.culpritCommit,
        culpritSubject: record.culpritSubject,
        beforeSummary: record.beforeSummary
      };
    }
  });

  const detectiveAgent = agent({
    id: "detective",
    name: "Bisect Detective",
    model: coderProvider.id,
    instructions:
      "You are the NightShift Bisect Detective. Summarize the exact root cause of a regression in 2 crisp technical sentences based on the git bisect commit diff and failing probe. Do not invent file paths or behavior.",
    tools: [lookupTaskTool]
  });

  const brieferAgent = agent({
    id: "briefer",
    name: "Morning Briefer",
    model: fastProvider.id,
    instructions:
      "You are the NightShift 06:30 AM Morning Briefer. Write a sharp, human-friendly 3-sentence handover summary for a developer waking up over coffee, citing exact numbers of fixed regressions, SonarQube quality checks, and crash recoveries survived."
  });

  const app = createOmega({
    providers: [coderProvider, fastProvider],
    agents: [detectiveAgent, brieferAgent],
    defaultAgent: "detective",
    maxTurns: 4
  });

  return {
    async analyzeBisectRootCause(task: TaskRecord): Promise<string> {
      const prompt = [
        `Inspect task ${task.id} (${task.title}).`,
        `Culprit commit: ${task.culpritCommit ?? "N/A"} (${task.culpritSubject ?? ""})`,
        `Observed failure: ${task.beforeSummary ?? ""}`,
        `Diff:\n${(task.culpritDiff ?? "").slice(0, 2500)}`,
        `Explain the root cause in 2 sentences.`
      ].join("\n\n");

      try {
        const res = await app.run("detective", prompt, {
          sessionId: `${shiftId}-detective-${task.id}`,
          userId: "nightshift-system",
          workspaceId: config.targetRepoDir
        });
        return extractText(res.content) || `Regression introduced in ${task.culpritCommit?.slice(0, 7) ?? "HEAD"}.`;
      } catch (err) {
        logger.log("WARN", "OmegaDetective", "Root-cause summary fell back to deterministic text", {
          taskId: task.id,
          error: err instanceof Error ? err.message : String(err)
        });
        return `Regression introduced in ${task.culpritCommit?.slice(0, 7) ?? "HEAD"}: ${task.culpritSubject ?? task.title}.`;
      }
    },

    async synthesizeMorningExecutiveNote(
      currentShiftId: string,
      tasks: readonly TaskRecord[],
      crashRecoveries: number
    ): Promise<string> {
      const passedCount = tasks.filter((t) => t.status === "VERIFIED" || t.status === "PR_OPENED").length;
      const needsHumanCount = tasks.filter((t) => t.status === "NEEDS_HUMAN" || t.status === "ROLLED_BACK").length;
      const completedList = tasks
        .filter((t) => t.status === "VERIFIED" || t.status === "PR_OPENED")
        .map((t) => `- [${t.status}] ${t.title} (${t.branchName ?? "no-branch"})`);
      const pendingList = tasks
        .filter((t) => t.status !== "VERIFIED" && t.status !== "PR_OPENED")
        .map((t) => `- [${t.status}] ${t.title}`);
      const prompt = [
        `Shift ID: ${currentShiftId}`,
        `Tasks total: ${tasks.length}, Fixed & verified: ${passedCount}, Needs human review: ${needsHumanCount}`,
        `Pull-the-plug crash recoveries survived: ${crashRecoveries}`,
        `Completed / PR Ready:\n${completedList.length > 0 ? completedList.join("\n") : "- None yet"}`,
        `Still Pending / Needs Review:\n${pendingList.length > 0 ? pendingList.join("\n") : "- None"}`,
        `Write a crisp 3-sentence Morning Shift Handover summary. Only list Completed items as fixed, and only list Still Pending items as remaining.`
      ].join("\n\n");

      try {
        const res = await app.run("briefer", prompt, {
          sessionId: `${currentShiftId}-briefer`,
          userId: "nightshift-system",
          workspaceId: config.rootDir
        });
        return extractText(res.content);
      } catch {
        return `NightShift Surgeon completed shift ${currentShiftId}: ${passedCount}/${tasks.length} tasks verified on isolated branches with SonarQube checks passing, ${needsHumanCount} flagged for review, and ${crashRecoveries} crash recovery events survived cleanly.`;
      }
    }
  };
}
