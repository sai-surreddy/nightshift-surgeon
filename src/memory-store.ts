import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  SqliteVectorMemoryStore,
  type MemoryKind,
  type MemoryRecord
} from "@future-agi/omega-memory";

export interface NightShiftLessonInput {
  readonly kind: MemoryKind;
  readonly taskId: string;
  readonly targetFile: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly importance?: number;
}

/**
 * Persistent episodic & procedural memory backed by `@future-agi/omega-memory`'s
 * `SqliteVectorMemoryStore` (`node:sqlite`, cross-platform without symlink locks)
 * so NightShift learns from overnight verification failures and repairs across runs.
 */
export class NightShiftMemory {
  private readonly dbPath: string;
  private readonly workspaceId: string;

  constructor(runsDir: string, workspaceId: string, fileName = "omega-memory.db") {
    mkdirSync(runsDir, { recursive: true });
    this.workspaceId = workspaceId;
    this.dbPath = path.join(runsDir, fileName);
  }

  private async withStore<T>(fn: (store: SqliteVectorMemoryStore) => Promise<T>): Promise<T> {
    const store = await SqliteVectorMemoryStore.open(this.dbPath);
    try {
      return await fn(store);
    } finally {
      await store.close();
    }
  }

  async recordLesson(input: NightShiftLessonInput): Promise<MemoryRecord> {
    const content = `[${input.taskId} · ${input.targetFile}] ${input.content}`;
    const tags = [...new Set([input.taskId, input.targetFile, ...input.tags])];
    const importance = input.importance ?? 0.85;

    return this.withStore(async (store) => {
      const normalized = content.trim().toLowerCase();
      const existing = (
        await store.list("workspace", {
          identity: { workspaceId: this.workspaceId, agentId: "nightshift-surgeon" }
        })
      ).find(
        (record) =>
          record.kind === input.kind && record.content.trim().toLowerCase() === normalized
      );

      if (existing) {
        return store.putExact({
          ...existing,
          tags: [...new Set([...(existing.tags ?? []), ...tags])],
          importance: Math.max(existing.importance ?? 0, importance),
          updatedAt: new Date().toISOString()
        });
      }

      return store.put({
        kind: input.kind,
        scope: "workspace",
        workspaceId: this.workspaceId,
        agentId: "nightshift-surgeon",
        content,
        tags,
        importance
      });
    });
  }

  async recallLessons(queryText: string, limit = 4): Promise<MemoryRecord[]> {
    return this.withStore(async (store) => {
      const results = await store.search({
        text: queryText,
        scopes: ["workspace", "agent"],
        workspaceId: this.workspaceId,
        agentId: "nightshift-surgeon",
        limit
      });
      return results.map((r) => r.record);
    });
  }

  async listLessons(): Promise<MemoryRecord[]> {
    return this.withStore((store) =>
      store.list("workspace", {
        identity: { workspaceId: this.workspaceId, agentId: "nightshift-surgeon" }
      })
    );
  }
}
