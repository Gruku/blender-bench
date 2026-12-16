// User intent: ONE resolver for "which runs/ tree is this process looking at", shared by the
// run listing, the sync engine and the pull code so they can never disagree (BENCH_RUNS_DIR wins).
import fs from "node:fs";
import path from "node:path";
import { defaultRepoRoot } from "./repoRoot";

/** BENCH_RUNS_DIR, else <repo root>/runs. */
export function resolveRunsDir(): string {
  return process.env.BENCH_RUNS_DIR ? path.resolve(process.env.BENCH_RUNS_DIR) : path.join(defaultRepoRoot(), "runs");
}

/**
 * Only the primary checkout's runs/ is synced into, because a worktree's runs/ is a throwaway
 * copy: the runs dir's parent must hold a real `.git` DIRECTORY (a worktree has a `.git` file).
 * BENCH_SYNC=1 overrides for unusual layouts.
 */
export function syncAllowedFor(runsDir: string): boolean {
  if (process.env.BENCH_SYNC === "1") return true;
  try {
    return fs.statSync(path.join(path.dirname(runsDir), ".git")).isDirectory();
  } catch {
    return false;
  }
}
