/**
 * User intent: show how many runs we already have for a given evaluation cell,
 * and flag the cells still short of N (default 3) — so it's obvious at a glance
 * what still needs running rather than having to count run directories by hand.
 *
 * Pure (no `server-only`, no fs) so the Eval Lab can compute this client-side.
 */

import type { RunMode } from "./modes";

/** Reps wanted per cell before it counts as covered. */
export const DEFAULT_COVERAGE_TARGET = 3;

/** Structural subset of a run — only what identifies its cell and its outcome. */
export type CoverageRun = {
  task: string;
  contestant: string;
  mode: RunMode;
  status: string;
  /**
   * True when the run is on an older prompt epoch than the task's current one (a breaking
   * change since): it answered a different prompt, so it is not a rep for the current one.
   * Omitted/false otherwise (including unknown versions).
   */
  staleEpoch?: boolean;
};

export type CoverageCell = {
  task: string;
  contestant: string;
  mode: RunMode;
  /** Runs that finished ok on the current prompt epoch — the only ones that count as a rep. */
  ok: number;
  /** All runs in the cell, failures included. */
  total: number;
  target: number;
  under: boolean;
};

/**
 * NUL-separated, matching the codebase's collision-safe pair keys (see
 * `modes.ts`): a plain join would make ("a","bc") and ("ab","c") collide.
 */
export function coverageCellKey(task: string, contestant: string, mode: RunMode): string {
  return `${task}\u0000${contestant}\u0000${mode}`;
}

/**
 * Group runs into (task × contestant × mode) cells.
 *
 * Only `status === "ok"` counts toward `ok`: a model_error or hang produced no
 * usable result, so treating it as a rep would overstate coverage and hide work
 * that still needs doing. ("ok" already folds in budget-exhausted runs that
 * nonetheless produced a scene — see protocol.py.)
 */
export function computeCoverage(
  runs: CoverageRun[],
  target: number = DEFAULT_COVERAGE_TARGET,
): Map<string, CoverageCell> {
  const cells = new Map<string, CoverageCell>();

  for (const run of runs) {
    const key = coverageCellKey(run.task, run.contestant, run.mode);
    let cell = cells.get(key);
    if (!cell) {
      cell = {
        task: run.task,
        contestant: run.contestant,
        mode: run.mode,
        ok: 0,
        total: 0,
        target,
        under: true,
      };
      cells.set(key, cell);
    }
    cell.total += 1;
    if (run.status === "ok" && !run.staleEpoch) cell.ok += 1;
    cell.under = cell.ok < target;
  }

  return cells;
}
