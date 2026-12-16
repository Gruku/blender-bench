import { describe, expect, it } from "vitest";
import { matrixCellsFromUnified } from "./matrixFromUnified";
import type { AxisState, RunDrift } from "./runDrift";
import type { UnifiedRun } from "./runsUnified";

/** Drift with every axis current except the ones named. */
function drift(over: Partial<Record<"task" | "system" | "harness" | "blocks" | "category", AxisState>> = {}): RunDrift {
  const axis = (state: AxisState) => ({ state, ran: null, latest: null });
  const axes = {
    task: axis(over.task ?? "current"),
    system: axis(over.system ?? "current"),
    harness: axis(over.harness ?? "current"),
    blocks: axis(over.blocks ?? "current"),
    category: axis(over.category ?? "current"),
  };
  const states = Object.values(axes).map((a) => a.state);
  return {
    axes,
    overall: states.every((s) => s === "current") ? "green" : states.includes("stale") ? "stale" : "unknown",
  };
}

/**
 * The fleet matrix must be recomputed from run-level data: each runner's
 * api/run-matrix is a PRE-AGGREGATED view of its own disk, and summing those
 * double-counts any run present on two runners.
 */

function run(over: Partial<UnifiedRun> & { id: string }): UnifiedRun {
  return {
    origin: "local",
    task: "cabin-pond",
    contestant: "claude-sonnet-5/raw",
    mode: "full",
    status: "ok",
    drift: drift(),
    coverageKey: "cabin-pond|claude-sonnet-5/raw|full",
    local: null,
    remoteOn: [],
    ranOn: "local",
    ...over,
  };
}

describe("matrixCellsFromUnified", () => {
  it("counts successes and failures per task/contestant/mode", () => {
    const cells = matrixCellsFromUnified([
      run({ id: "a__20260717-010000", status: "ok" }),
      run({ id: "b__20260717-020000", status: "ok" }),
      run({ id: "c__20260717-030000", status: "model_error" }),
    ]);

    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      task: "cabin-pond",
      contestant: "claude-sonnet-5/raw",
      mode: "full",
      total: 3,
      successful: 2,
      failed: 1,
    });
  });

  it("counts a refused run as failed, never as a success", () => {
    const cells = matrixCellsFromUnified([
      run({ id: "a__20260717-010000", status: "ok" }),
      run({ id: "r__20260717-020000", status: "refused" }),
    ]);
    expect(cells[0]).toMatchObject({ total: 2, successful: 1, failed: 1,
                                     latest_status: "refused" });
  });

  it("does not double-count a run held by two runners", () => {
    // The whole reason this module exists.
    const cells = matrixCellsFromUnified([
      run({ id: "shared__20260717-010000", remoteOn: ["a", "b"] }),
    ]);
    expect(cells[0].total).toBe(1);
  });

  it("separates modes into their own cells", () => {
    const cells = matrixCellsFromUnified([
      run({ id: "a__20260717-010000", mode: "full" }),
      run({ id: "b__20260717-020000", mode: "oneshot" }),
    ]);
    expect(cells.map((c) => c.mode).sort()).toEqual(["full", "oneshot"]);
  });

  it("reports the newest run as latest", () => {
    const cells = matrixCellsFromUnified([
      run({ id: "old__20260717-010000", status: "ok" }),
      run({ id: "new__20260717-090000", status: "model_error" }),
    ]);
    expect(cells[0].latest_run_id).toBe("new__20260717-090000");
    expect(cells[0].latest_status).toBe("model_error");
  });

  it("orders by timestamp, not by the whole id, across reps", () => {
    // Real ids differ at the rep segment before the stamp, so comparing whole
    // ids ranks r2 above r1 regardless of when either actually ran.
    const cells = matrixCellsFromUnified([
      run({ id: "cabin-pond__sonnet-5__r2__20260101-000000", status: "ok" }),
      run({ id: "cabin-pond__sonnet-5__r1__20260201-000000", status: "model_error" }),
    ]);
    expect(cells[0].latest_run_id).toBe("cabin-pond__sonnet-5__r1__20260201-000000");
    expect(cells[0].latest_status).toBe("model_error");
  });

  it("marks a cell partial when a run has no local metrics to read", () => {
    // A run that lives only on a non-active runner was never pulled, so its
    // cost and prompt version are genuinely unknown — say so rather than
    // reporting a confident wrong number.
    const cells = matrixCellsFromUnified([
      run({ id: "remote__20260717-010000", origin: "remote-only", local: null, drift: null, remoteOn: ["b"] }),
    ]);
    expect(cells[0].partial).toBe(true);
  });

  it("is not partial when every run is on local disk", () => {
    const cells = matrixCellsFromUnified([
      run({ id: "local__20260717-010000", origin: "local", local: {} as never }),
    ]);
    expect(cells[0].partial).toBe(false);
  });

  it("counts current_* only from runs it can actually classify", () => {
    const cells = matrixCellsFromUnified([
      run({ id: "green__20260717-010000", local: {} as never, drift: drift(), status: "ok" }),
      run({ id: "stale__20260717-020000", local: {} as never, drift: drift({ task: "stale" }), status: "ok" }),
      run({ id: "unknown__20260717-030000", origin: "remote-only", drift: null, status: "ok" }),
    ]);

    expect(cells[0].total).toBe(3);
    // Only the green one is on the current prompt; the unclassifiable remote
    // run must not inflate the current counts.
    expect(cells[0].current_total).toBe(1);
    expect(cells[0].current_successful).toBe(1);
    expect(cells[0].partial).toBe(true);
  });

  it("classifies current on the task prompt only, exactly like the console", () => {
    // The source toggle is a FILTER, not a change of meaning. The console
    // (_run_matrix_cells) compares the task prompt version alone. Using
    // drift.overall (all five axes) instead made a system-prompt bump flip
    // every local run to "outdated" the moment ALL RUNNERS was selected —
    // cellHistory then reads current_total===0, skipCompleted stops skipping,
    // and SELECT UNRUN offers to re-queue the whole benchmark for real money.
    const cells = matrixCellsFromUnified([
      run({
        id: "sys-drift__20260717-010000",
        local: {} as never,
        drift: drift({ system: "stale" }),
        status: "ok",
      }),
    ]);

    expect(cells[0].current_total).toBe(1);
    expect(cells[0].current_successful).toBe(1);
  });

  it("populates latest_prompt_version so the badge cannot invent one", () => {
    // The cell renderer falls back to "v1" when this is missing, producing a
    // "v1 -> v1" outdated badge for a healthy run — telling the operator to
    // rerun a run because it is outdated relative to itself.
    const cells = matrixCellsFromUnified([
      run({
        id: "local__20260717-010000",
        local: { promptVersionRecorded: "v3" } as never,
        status: "ok",
      }),
    ]);
    expect(cells[0].latest_prompt_version).toBe("v3");
  });

  it("treats legacy runs without a recorded prompt as v1, like the console", () => {
    const legacy = drift({ task: "unknown" });
    legacy.axes.task = { state: "unknown", ran: null, latest: "v1" };
    const local = { promptVersionRecorded: null } as unknown as UnifiedRun["local"];
    const [cell] = matrixCellsFromUnified([run({ id: "c__m__r1__20260714-034705", drift: legacy, local })]);
    expect(cell).toMatchObject({ current_total: 1, current_successful: 1, latest_prompt_version: "v1" });
    const behind = drift({ task: "unknown" });
    behind.axes.task = { state: "unknown", ran: null, latest: "v2" };
    const [old] = matrixCellsFromUnified([run({ id: "c__m__r1__20260714-034706", drift: behind, local })]);
    expect(old.current_total).toBe(0);
  });

  it("records which runners hold the cell's runs", () => {
    const cells = matrixCellsFromUnified([
      run({ id: "a__20260717-010000", remoteOn: ["a"] }),
      run({ id: "b__20260717-020000", remoteOn: ["b", "a"] }),
    ]);
    expect(cells[0].runners?.sort()).toEqual(["a", "b"]);
  });
});

describe("matrixCellsFromUnified compatibility epochs", () => {
  it("counts an older same-epoch (compatible) run as current and an older-epoch (stale) run as not", () => {
    const [cell] = matrixCellsFromUnified([
      run({ id: "a__20260717-010000", drift: drift({ task: "current" }) }),
      run({ id: "b__20260717-020000", drift: drift({ task: "compatible" }) }),
      run({ id: "c__20260717-030000", drift: drift({ task: "stale" }) }),
    ]);
    expect(cell.total).toBe(3);
    expect(cell.current_total).toBe(2);
  });
});
