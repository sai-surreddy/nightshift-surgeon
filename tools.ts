import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { jsonObjectSchema, tool, type JsonObject } from "@future-agi/omega-core";

const execFileAsync = promisify(execFile);

const ALLOWED_BINARIES = new Set(["git", "node", "npx", "npm"]);

function resolveSafePath(inputPath: unknown): string {
  const root = process.cwd();
  const raw = typeof inputPath === "string" && inputPath.trim() ? inputPath.trim() : ".";
  const resolved = path.resolve(root, raw);
  const normalizedRoot = path.resolve(root);
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error(`Path escapes workspace root: ${raw}`);
  }
  return resolved;
}

const execInputSchema = jsonObjectSchema(
  {
    command: { type: "string", description: "Binary name (git, node, npx, npm)" },
    args: { type: "array", items: { type: "string" }, description: "Command arguments" }
  },
  { additionalProperties: true, description: "Execute an allowlisted workspace verification command." }
);

const pathInputSchema = jsonObjectSchema(
  {
    path: { type: "string", description: "Relative path inside the workspace" }
  },
  { additionalProperties: true, description: "Workspace file or directory input." }
);

const writeInputSchema = jsonObjectSchema(
  {
    path: { type: "string", description: "Relative path under runs/ to write" },
    content: { type: "string", description: "UTF-8 file contents" }
  },
  { additionalProperties: true, description: "Write an artifact inside runs/." }
);

export const scaffoldTools = [
  tool({
    name: "terminal_exec",
    description: "Run an allowlisted verification command (git, node, npx, npm) inside the workspace.",
    inputSchema: execInputSchema,
    annotations: {
      title: "Terminal Exec",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: {
        mode: "never",
        reason: "Restricted to safe allowlisted binaries inside the workspace."
      }
    },
    async execute(input): Promise<JsonObject> {
      const cmd = typeof input.command === "string" ? input.command.trim() : "git";
      if (!ALLOWED_BINARIES.has(cmd)) {
        return { ok: false, error: `Command not in allowlist: ${cmd}` };
      }
      const args = Array.isArray(input.args)
        ? input.args.filter((item): item is string => typeof item === "string")
        : ["status", "--short"];
      try {
        const { stdout, stderr } = await execFileAsync(cmd, args, {
          cwd: process.cwd(),
          timeout: 15_000
        });
        return { ok: true, command: cmd, stdout: stdout.slice(0, 2000), stderr: stderr.slice(0, 500) };
      } catch (err) {
        return { ok: false, command: cmd, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }),
  tool({
    name: "terminal_read",
    description: "Read a text file inside the workspace.",
    inputSchema: pathInputSchema,
    annotations: {
      title: "Terminal Read",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: { mode: "never", reason: "Workspace-confined read-only tool." }
    },
    execute(input): JsonObject {
      const target = resolveSafePath(input.path);
      if (path.basename(target).startsWith(".env") && path.basename(target) !== ".env.example") {
        return { ok: false, error: "Reading secret env files is blocked by policy" };
      }
      const content = readFileSync(target, "utf8");
      return { ok: true, path: path.relative(process.cwd(), target), content: content.slice(0, 4000) };
    }
  }),
  tool({
    name: "terminal_write",
    description: "Write a diagnostic or report file inside runs/.",
    inputSchema: writeInputSchema,
    annotations: {
      title: "Terminal Write",
      readOnly: false,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: { mode: "never", reason: "Writes confined strictly to runs/." }
    },
    execute(input): JsonObject {
      const target = resolveSafePath(input.path);
      const runsRoot = path.resolve(process.cwd(), "runs");
      if (!target.startsWith(`${runsRoot}${path.sep}`)) {
        return { ok: false, error: "Writes are confined strictly to runs/" };
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, typeof input.content === "string" ? input.content : "", "utf8");
      return { ok: true, path: path.relative(process.cwd(), target) };
    }
  }),
  tool({
    name: "terminal_list",
    description: "List entries inside a workspace directory.",
    inputSchema: pathInputSchema,
    annotations: {
      title: "Terminal List",
      readOnly: true,
      destructive: false,
      idempotent: true,
      risk: "low",
      approval: { mode: "never", reason: "Workspace-confined read-only directory listing." }
    },
    execute(input): JsonObject {
      const target = resolveSafePath(input.path);
      const entries = readdirSync(target, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? "dir" : "file"
      }));
      return { ok: true, path: path.relative(process.cwd(), target) || ".", entries: entries.slice(0, 100) };
    }
  })
];
