// User intent: let the Matrix answer "what runs exist across ALL my runners?"
// without lying. Each runner's api/run-matrix is pre-aggregated from its own
// disk, so those cells cannot be merged — summing double-counts a run held by
// two runners. This recomputes cells from the deduped run-level set instead,
// and marks a cell partial when it contains runs it cannot fully read.
import type { FleetMatrixCell } from "./evalWorkspace";
import type { UnifiedRun } from "./runsUnified";

/** The trailing YYYYMMDD-HHMMSS stamp, which is what actually orders runs. */
function stampOf(id: string): string {
  return id.match(/(\d{8}-\d{6})$/)?.[1] ?? id;
}

function cellKey(run: UnifiedRun): string {
  return `${run.task}\u0000${run.contestant}\u0000${run.mode}`;
}

/**
 * Build matrix cells from merged, deduped runs.
 *
 * `current_*` counts runs whose TASK prompt is current or compatible (same
 * compatibility epoch, see promptCompat) — the console's `_run_matrix_cells` still
 * compares the version string alone.
 * Matching it is essential: the source toggle is a filter, not a change of
 * meaning. Classifying on drift.overall (all five axes) instead made a system
 * prompt bump flip every local run to "outdated" the moment the fleet view was
 * selected, which turns SELECT UNRUN into "re-queue the whole benchmark".
 *
 * A run living solely on a non-active runner was never pulled, so its prompt
 * version is unknown — it counts toward `total` but never toward `current_*`.
 * Such a cell is flagged `partial` so the UI can say the detail is missing
 * rather than imply a confident zero.
 */
export function matrixCellsFromUnified(runs: UnifiedRun[]): FleetMatrixCell[] {
  const groups = new Map<string, UnifiedRun[]>();
  for (const run of runs) {
    const key = cellKey(run);
    const bucket = groups.get(key);
    if (bucket) bucket.push(run);
    else groups.set(key, [run]);
  }

  const cells: FleetMatrixCell[] = [];
  for (const bucket of groups.values()) {
    // Compare the trailing YYYYMMDD-HHMMSS stamp, never the whole id: ids
    // within one cell differ at the rep segment, so a plain string compare
    // ranks `…__r2__20260101-000000` above `…__r1__20260201-000000` and calls
    // the older run the latest.
    const latest = bucket.reduce((newest, run) =>
      (stampOf(run.id) > stampOf(newest.id) ? run : newest));
    const current = bucket.filter((run) => {
      const axis = run.drift?.axes.task;
      // An older version in the same compatibility epoch still counts as current.
      if (axis?.state === "current" || axis?.state === "compatible") return true;
      // Legacy metrics without prompt_version are v1 (the console's own rule), so
      // they are current while the task is still at v1 rather than "outdated v1→v1".
      return axis?.state === "unknown" && run.local !== null && axis.ran == null && axis.latest === "v1";
    });
    const runners = [...new Set(bucket.flatMap((run) => run.remoteOn))].sort();
    const first = bucket[0];

    cells.push({
      task: first.task,
      contestant: first.contestant,
      mode: first.mode,
      total: bucket.length,
      successful: bucket.filter((run) => run.status === "ok").length,
      failed: bucket.filter((run) => run.status !== "ok").length,
      current_total: current.length,
      current_successful: current.filter((run) => run.status === "ok").length,
      current_failed: current.filter((run) => run.status !== "ok").length,
      latest_run_id: latest.id,
      latest_status: latest.status,
      // Null rather than absent: the cell renderer falls back to "v1" on a
      // missing value, which invents a version the run never claimed.
      latest_prompt_version: latest.local ? latest.local.promptVersionRecorded ?? "v1" : null,
      partial: bucket.some((run) => run.local === null),
      runners,
    });
  }
  return cells;
}
