import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface NightShiftConfig {
  readonly rootDir: string;
  readonly runsDir: string;
  readonly worktreesDir: string;
  readonly targetRepoDir: string;
  readonly tirionExecutable: string;
  readonly openaiBaseUrl: string;
  readonly nvidiaApiKey: string;
  readonly primaryModel: string;
  readonly backupModels: readonly string[];
  readonly fastModel: string;
  readonly shiftHours: number;
  readonly sweepIntervalSeconds: number;
  readonly githubToken?: string;
  readonly githubOwner?: string;
  readonly githubRepo?: string;
  readonly sonarHostUrl?: string;
  readonly sonarToken?: string;
  readonly sonarOrg?: string;
  readonly sonarProjectKey?: string;
  readonly targetSonarProjectKey?: string;
}

const DEFAULT_TIRION_EXE = path.join(
  process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? "C:\\Users\\Public", "AppData", "Local"),
  "Programs",
  "tirion",
  "tirion.exe"
);

/** Parse a `.env` file into `process.env` without overwriting existing env vars. */
export function loadDotEnv(envPath: string): void {
  if (!existsSync(envPath)) {
    return;
  }
  const raw = readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Build validated runtime configuration for NightShift Surgeon. */
export function loadConfig(rootDir = process.cwd()): NightShiftConfig {
  loadDotEnv(path.join(rootDir, ".env"));

  const backupRaw =
    process.env.NIGHTSHIFT_BACKUP_MODELS ??
    "nvidia/nemotron-3.5-super-vl-120b-a12b,qwen/qwen4-35b-a3b,poolside/laguna-xs-2.1";

  const tirionCandidate = process.env.TIRION_EXE ?? DEFAULT_TIRION_EXE;
  const tirionExecutable = existsSync(tirionCandidate) ? tirionCandidate : "tirion";

  return {
    rootDir,
    runsDir: path.join(rootDir, "runs"),
    worktreesDir: path.join(rootDir, "worktrees"),
    targetRepoDir: path.resolve(rootDir, process.env.TARGET_REPO_DIR ?? "../pulsepay-target"),
    tirionExecutable,
    openaiBaseUrl: process.env.OPENAI_BASE_URL ?? "https://integrate.api.nvidia.com/v1",
    nvidiaApiKey: process.env.NVIDIA_API_KEY ?? "",
    primaryModel: process.env.NIGHTSHIFT_PRIMARY_MODEL ?? "nvidia/nemotron-3-ultra-550b-a55b",
    backupModels: backupRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    fastModel: process.env.NIGHTSHIFT_FAST_MODEL ?? "nvidia/nemotron-3.5-lightning-30b-a3b",
    shiftHours: parsePositiveNumber(process.env.SHIFT_HOURS, 6),
    sweepIntervalSeconds: parsePositiveNumber(process.env.SWEEP_INTERVAL_SECONDS, 300),
    githubToken: process.env.GITHUB_TOKEN || undefined,
    githubOwner: process.env.GITHUB_OWNER || undefined,
    githubRepo: process.env.GITHUB_REPO || undefined,
    sonarHostUrl: process.env.SONAR_HOST_URL || undefined,
    sonarToken: process.env.SONAR_TOKEN || undefined,
    sonarOrg: process.env.SONAR_ORG || undefined,
    sonarProjectKey: process.env.SONAR_PROJECT_KEY || undefined,
    targetSonarProjectKey: process.env.TARGET_SONAR_PROJECT_KEY || undefined
  };
}
