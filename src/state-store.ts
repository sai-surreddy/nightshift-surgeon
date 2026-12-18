import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type TaskKind = "regression" | "sonar" | "github_issue" | "test_failure" | "docs";

export type TaskStatus =
  | "QUEUED"
  | "BISECTED"
  | "TEST_WRITTEN"
  | "PATCHED"
  | "VERIFIED"
  | "PR_OPENED"
  | "ROLLED_BACK"
  | "NEEDS_HUMAN";

export interface ShiftRecord {
  readonly id: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly status: "RUNNING" | "COMPLETED" | "INTERRUPTED";
  readonly crashRecoveries: number;
  readonly sweepsCompleted: number;
}

export interface TaskRecord {
  readonly id: string;
  readonly shiftId: string;
  readonly kind: TaskKind;
  readonly title: string;
  readonly probeId: string;
  readonly targetFile: string;
  readonly status: TaskStatus;
  readonly culpritCommit: string | null;
  readonly culpritSubject: string | null;
  readonly culpritDiff: string | null;
  readonly bisectStepsJson: string | null;
  readonly branchName: string | null;
  readonly worktreePath: string | null;
  readonly attempts: number;
  readonly beforeSummary: string | null;
  readonly afterSummary: string | null;
  readonly patchDiff: string | null;
  readonly prUrl: string | null;
  readonly lastError: string | null;
  readonly sourceMetadata: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ModelTelemetryInput {
  readonly shiftId: string;
  readonly taskId?: string;
  readonly agent: string;
  readonly model: string;
  readonly fallbackFrom?: string;
  readonly latencyMs: number;
  readonly status: "OK" | "FALLBACK" | "RATE_LIMIT" | "ERROR";
  readonly tokensUsed?: number;
  readonly note?: string;
}

export interface ModelTelemetryRecord {
  readonly id: number;
  readonly shiftId: string;
  readonly taskId: string | null;
  readonly agent: string;
  readonly model: string;
  readonly fallbackFrom: string | null;
  readonly latencyMs: number;
  readonly status: string;
  readonly tokensUsed: number;
  readonly note: string | null;
  readonly createdAt: string;
}

export interface ShiftEventRecord {
  readonly id: number;
  readonly shiftId: string;
  readonly taskId: string | null;
  readonly phase: string;
  readonly message: string;
  readonly createdAt: string;
}

/** Crash-safe SQLite state ledger using Node 24's built-in `node:sqlite`. */
export class ShiftStateStore {
  private readonly db: DatabaseSync;

  constructor(runsDir: string, dbFileName = "state.db") {
    mkdirSync(runsDir, { recursive: true });
    this.db = new DatabaseSync(path.join(runsDir, dbFileName));
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.initSchema();
    this.ensureColumn("tasks", "source_metadata", "TEXT");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shifts (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        status TEXT NOT NULL,
        crash_recoveries INTEGER NOT NULL DEFAULT 0,
        sweeps_completed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        shift_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        probe_id TEXT NOT NULL,
        target_file TEXT NOT NULL,
        status TEXT NOT NULL,
        culprit_commit TEXT,
        culprit_subject TEXT,
        culprit_diff TEXT,
        bisect_steps_json TEXT,
        branch_name TEXT,
        worktree_path TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        before_summary TEXT,
        after_summary TEXT,
        patch_diff TEXT,
        pr_url TEXT,
        last_error TEXT,
        source_metadata TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shift_id TEXT NOT NULL,
        task_id TEXT,
        agent TEXT NOT NULL,
        model TEXT NOT NULL,
        fallback_from TEXT,
        latency_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS shift_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shift_id TEXT NOT NULL,
        task_id TEXT,
        phase TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Start a new shift or resume an active interrupted shift (pull-the-plug recovery). */
  startOrResumeShift(newShiftId: string): { shift: ShiftRecord; resumed: boolean } {
    const active = this.db
      .prepare("SELECT * FROM shifts WHERE status = 'RUNNING' ORDER BY started_at DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;

    if (active) {
      const id = String(active.id);
      this.db
        .prepare("UPDATE shifts SET crash_recoveries = crash_recoveries + 1 WHERE id = ?")
        .run(id);
      const updated = this.getShift(id);
      if (!updated) {
        throw new Error(`Failed to reload resumed shift ${id}`);
      }
      this.recordEvent(id, null, "CRASH_RECOVERY", "Process restarted; resumed active shift from SQLite checkpoint.");
      return { shift: updated, resumed: true };
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO shifts (id, started_at, ended_at, status, crash_recoveries, sweeps_completed) VALUES (?, ?, NULL, 'RUNNING', 0, 0)"
      )
      .run(newShiftId, now);
    const created = this.getShift(newShiftId);
    if (!created) {
      throw new Error(`Failed to create shift ${newShiftId}`);
    }
    this.recordEvent(newShiftId, null, "SHIFT_STARTED", "NightShift Surgeon initialized new shift.");
    return { shift: created, resumed: false };
  }

  getShift(shiftId: string): ShiftRecord | null {
    const row = this.db.prepare("SELECT * FROM shifts WHERE id = ?").get(shiftId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapShift(row) : null;
  }

  getLatestShift(): ShiftRecord | null {
    const row = this.db.prepare("SELECT * FROM shifts ORDER BY started_at DESC LIMIT 1").get() as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapShift(row) : null;
  }

  private mapShift(row: Record<string, unknown>): ShiftRecord {
    return {
      id: String(row.id),
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : null,
      status: String(row.status) as ShiftRecord["status"],
      crashRecoveries: Number(row.crash_recoveries),
      sweepsCompleted: Number(row.sweeps_completed)
    };
  }

  incrementSweeps(shiftId: string): void {
    this.db.prepare("UPDATE shifts SET sweeps_completed = sweeps_completed + 1 WHERE id = ?").run(shiftId);
  }

  completeShift(shiftId: string): void {
    this.db
      .prepare("UPDATE shifts SET status = 'COMPLETED', ended_at = ? WHERE id = ?")
      .run(new Date().toISOString(), shiftId);
    this.recordEvent(shiftId, null, "SHIFT_COMPLETED", "NightShift Surgeon completed shift and generated Morning Report.");
  }

  upsertQueuedTask(input: {
    id: string;
    shiftId: string;
    kind: TaskKind;
    title: string;
    probeId: string;
    targetFile: string;
    beforeSummary: string;
    sourceMetadata?: string;
  }): TaskRecord {
    const existing = this.getTask(input.id);
    if (existing) {
      return existing;
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, shift_id, kind, title, probe_id, target_file, status,
          before_summary, source_metadata, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.shiftId,
        input.kind,
        input.title,
        input.probeId,
        input.targetFile,
        input.beforeSummary,
        input.sourceMetadata ?? null,
        now,
        now
      );
    this.recordEvent(input.shiftId, input.id, "QUEUED", `Queued task: ${input.title}`);
    const saved = this.getTask(input.id);
    if (!saved) {
      throw new Error(`Task ${input.id} not found after insert`);
    }
    return saved;
  }

  checkpointTask(
    taskId: string,
    patch: Partial<{
      status: TaskStatus;
      culpritCommit: string | null;
      culpritSubject: string | null;
      culpritDiff: string | null;
      bisectStepsJson: string | null;
      branchName: string | null;
      worktreePath: string | null;
      attempts: number;
      afterSummary: string | null;
      patchDiff: string | null;
      prUrl: string | null;
      lastError: string | null;
      sourceMetadata: string | null;
    }>
  ): TaskRecord {
    const current = this.getTask(taskId);
    if (!current) {
      throw new Error(`Cannot checkpoint unknown task ${taskId}`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE tasks SET
          status = ?,
          culprit_commit = ?,
          culprit_subject = ?,
          culprit_diff = ?,
          bisect_steps_json = ?,
          branch_name = ?,
          worktree_path = ?,
          attempts = ?,
          after_summary = ?,
          patch_diff = ?,
          pr_url = ?,
          last_error = ?,
          source_metadata = ?,
          updated_at = ?
        WHERE id = ?`
      )
      .run(
        patch.status ?? current.status,
        patch.culpritCommit !== undefined ? patch.culpritCommit : current.culpritCommit,
        patch.culpritSubject !== undefined ? patch.culpritSubject : current.culpritSubject,
        patch.culpritDiff !== undefined ? patch.culpritDiff : current.culpritDiff,
        patch.bisectStepsJson !== undefined ? patch.bisectStepsJson : current.bisectStepsJson,
        patch.branchName !== undefined ? patch.branchName : current.branchName,
        patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
        patch.attempts !== undefined ? patch.attempts : current.attempts,
        patch.afterSummary !== undefined ? patch.afterSummary : current.afterSummary,
        patch.patchDiff !== undefined ? patch.patchDiff : current.patchDiff,
        patch.prUrl !== undefined ? patch.prUrl : current.prUrl,
        patch.lastError !== undefined ? patch.lastError : current.lastError,
        patch.sourceMetadata !== undefined ? patch.sourceMetadata : current.sourceMetadata,
        now,
        taskId
      );

    if (patch.status && patch.status !== current.status) {
      this.recordEvent(current.shiftId, taskId, patch.status, `Task transitioned ${current.status} -> ${patch.status}`);
    }
    const updated = this.getTask(taskId);
    if (!updated) {
      throw new Error(`Task ${taskId} missing after update`);
    }
    return updated;
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(shiftId?: string): TaskRecord[] {
    const rows = shiftId
      ? (this.db.prepare("SELECT * FROM tasks WHERE shift_id = ? ORDER BY created_at ASC").all(shiftId) as Record<
          string,
          unknown
        >[])
      : (this.db.prepare("SELECT * FROM tasks ORDER BY created_at ASC").all() as Record<string, unknown>[]);
    return rows.map((row) => this.mapTask(row));
  }

  /** Return interrupted tasks first, then queued tasks, enabling clean crash recovery. */
  listResumableTasks(shiftId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE shift_id = ?
           AND status NOT IN ('VERIFIED', 'PR_OPENED', 'ROLLED_BACK', 'NEEDS_HUMAN')
         ORDER BY
           CASE status
             WHEN 'PATCHED' THEN 1
             WHEN 'TEST_WRITTEN' THEN 2
             WHEN 'BISECTED' THEN 3
             ELSE 4
           END,
           created_at ASC`
      )
      .all(shiftId) as Record<string, unknown>[];
    return rows.map((row) => this.mapTask(row));
  }

  recordModelTelemetry(input: ModelTelemetryInput): void {
    this.db
      .prepare(
        `INSERT INTO model_telemetry (
          shift_id, task_id, agent, model, fallback_from, latency_ms, status, tokens_used, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.shiftId,
        input.taskId ?? null,
        input.agent,
        input.model,
        input.fallbackFrom ?? null,
        input.latencyMs,
        input.status,
        input.tokensUsed ?? 0,
        input.note ?? null,
        new Date().toISOString()
      );
  }

  listModelTelemetry(shiftId: string): ModelTelemetryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM model_telemetry WHERE shift_id = ? ORDER BY id ASC")
      .all(shiftId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      shiftId: String(r.shift_id),
      taskId: r.task_id ? String(r.task_id) : null,
      agent: String(r.agent),
      model: String(r.model),
      fallbackFrom: r.fallback_from ? String(r.fallback_from) : null,
      latencyMs: Number(r.latency_ms),
      status: String(r.status),
      tokensUsed: Number(r.tokens_used),
      note: r.note ? String(r.note) : null,
      createdAt: String(r.created_at)
    }));
  }

  recordEvent(shiftId: string, taskId: string | null, phase: string, message: string): void {
    this.db
      .prepare("INSERT INTO shift_events (shift_id, task_id, phase, message, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(shiftId, taskId, phase, message, new Date().toISOString());
  }

  listEvents(shiftId: string): ShiftEventRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM shift_events WHERE shift_id = ? ORDER BY id ASC")
      .all(shiftId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      shiftId: String(r.shift_id),
      taskId: r.task_id ? String(r.task_id) : null,
      phase: String(r.phase),
      message: String(r.message),
      createdAt: String(r.created_at)
    }));
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    return {
      id: String(row.id),
      shiftId: String(row.shift_id),
      kind: String(row.kind) as TaskKind,
      title: String(row.title),
      probeId: String(row.probe_id),
      targetFile: String(row.target_file),
      status: String(row.status) as TaskStatus,
      culpritCommit: row.culprit_commit ? String(row.culprit_commit) : null,
      culpritSubject: row.culprit_subject ? String(row.culprit_subject) : null,
      culpritDiff: row.culprit_diff ? String(row.culprit_diff) : null,
      bisectStepsJson: row.bisect_steps_json ? String(row.bisect_steps_json) : null,
      branchName: row.branch_name ? String(row.branch_name) : null,
      worktreePath: row.worktree_path ? String(row.worktree_path) : null,
      attempts: Number(row.attempts),
      beforeSummary: row.before_summary ? String(row.before_summary) : null,
      afterSummary: row.after_summary ? String(row.after_summary) : null,
      patchDiff: row.patch_diff ? String(row.patch_diff) : null,
      prUrl: row.pr_url ? String(row.pr_url) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      sourceMetadata: row.source_metadata ? String(row.source_metadata) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }
}
