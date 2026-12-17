import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const SECRET_PATTERNS: readonly RegExp[] = [
  /nvapi-[A-Za-z0-9_-]{12,}/g,
  /ghp_[A-Za-z0-9]{12,}/g,
  /github_pat_[A-Za-z0-9_]{12,}/g,
  /sk-[A-Za-z0-9_-]{12,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi
];

/** Replace sensitive token patterns before writing logs or reports. */
export function redactSecrets(input: string): string {
  let clean = input;
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, "[REDACTED]");
  }
  return clean;
}

export type LogLevel = "INFO" | "WARN" | "ERROR" | "RECOVERY";

export class ShiftLogger {
  private readonly textLogPath: string;
  private readonly jsonlLogPath: string;

  constructor(runsDir: string) {
    mkdirSync(runsDir, { recursive: true });
    this.textLogPath = path.join(runsDir, "night-shift.log");
    this.jsonlLogPath = path.join(runsDir, "events.jsonl");
  }

  log(level: LogLevel, agent: string, event: string, detail?: Record<string, unknown>): void {
    const timestamp = new Date().toISOString();
    const safeEvent = redactSecrets(event);
    const serializedDetail = detail ? ` | ${redactSecrets(JSON.stringify(detail))}` : "";
    const line = `[${timestamp}] [${level}] [${agent}] ${safeEvent}${serializedDetail}\n`;
    appendFileSync(this.textLogPath, line, "utf8");

    const record = {
      timestamp,
      level,
      agent,
      event: safeEvent,
      detail: detail ? JSON.parse(redactSecrets(JSON.stringify(detail))) : undefined
    };
    appendFileSync(this.jsonlLogPath, `${JSON.stringify(record)}\n`, "utf8");
    console.log(line.trimEnd());
  }
}
