import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    pool: "threads",
    testTimeout: 30_000,
    hookTimeout: 20_000,
    include: ["tests/**/*.test.ts"],
    exclude: ["worktrees/**", "node_modules/**", "dist/**"]
  }
});
