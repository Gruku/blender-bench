import { homeJobRunner } from "./evalWorkspace";
import { describe, expect, it } from "vitest";
import {
  fleetFromListings,
  queueReadPath,
  mergeFleetRuns,
  jobRunnerFor,
  resumeTarget,
  limitInfo,
  finishState,
  olderHolder,
  unfinishableReason,
  hitLimit,
  lastAttemptNote,
  runStartedAt,
  spendByProvider,
  mergeKeySlots,
  contestantWriteTarget,
  allState,
  cellHistory,
  currentSuccessful,
  columnState,
  groupByContestant,
  pairKey,
  parsePairKey,
  proxyArtifact,
  rowState,
  runnerPath,
  selectionCounts,
  activePairKeys,
  setColumn,
  setRow,
  togglePair,
  unrunSelection,
  applyEffortToSlug,
  effortSelectOptions,
  pricePerMtok,
  runsByContestant,
  doneCostByPair,
  DEFAULT_TASK_MODES,
  taskSupportsMode,
  cellsForMode,
  stripThinkSuffix,
  emptyScope,
  scopeActive,
  scopedModels,
  scopedTasks,
  toggleScopeModel,
  toggleScopeTask,
  modelFamily,
  familyMembers,
  groupByFamily,
  scopeToFamily,
  isFamilyScope,
  scopedSetColumn,
  scopedSetRow,
  scopedAllKeys,
  scopedUnrunSelection,
  emptyTaskFilter,
  taskFilterActive,
  taskMatchesFilter,
  filterTasks,
  toggleFilterDifficulty,
  toggleShowRetired,
  toggleFilterRigidity,
  toggleFilterCategory,
  taskCategories,
  type Scope,
  type EvalTask,
  type ReasoningMeta,
  type QueueState,
  type RunMatrixCell,
  type RunSummary,
} from "./evalWorkspace";

const cells: RunMatrixCell[] = [
  { task: "a", contestant: "m1", total: 2, successful: 1, failed: 1, current_prompt_version: "v2", current_total: 2, current_successful: 1, current_failed: 1, latest_run_id: "r", latest_status: "ok", latest_prompt_version: "v2" },
  { task: "b", contestant: "m1", total: 1, successful: 0, failed: 1, current_prompt_version: "v1", current_total: 1, current_successful: 0, current_failed: 1, latest_run_id: "f", latest_status: "crash", latest_prompt_version: "v1" },
];

const queue: QueueState = {
  running: { id: "j", task: "b", contestant: "m2", status: "running", run_id: null, error: null, enqueued_iso: "" },
  pending: [], done: [], paused: null, counts: { pending: 0, done: 0, running: 1, total: 1 },
};

const tasks = ["a", "b"];
const models = ["m1", "m2"];

describe("selection counts", () => {
  it("excludes successful and active pairs when skip is on, without hiding failed-only pairs", () => {
    const selection = new Set([pairKey("a", "m1"), pairKey("b", "m1"), pairKey("a", "m2"), pairKey("b", "m2")]);
    expect(selectionCounts(selection, cells, queue, true)).toEqual({
      requested: 4, eligible: 2, successful: 1, active: 1,
    });
  });
  it("keeps every requested pair eligible when skip is off", () => {
    const selection = new Set([pairKey("a", "m1"), pairKey("b", "m1"), pairKey("a", "m2"), pairKey("b", "m2")]);
    const counts = selectionCounts(selection, cells, queue, false);
    expect(counts.eligible).toBe(4);
    // successful/active are still reported for display even when skip is off.
    expect(counts.successful).toBe(1);
    expect(counts.active).toBe(1);
  });
});

describe("cell history", () => {
  it("classifies never/done/failed/outdated and lets a current success win over a failure", () => {
    expect(cellHistory(undefined)).toBe("never");
    expect(cellHistory({ task: "x", contestant: "y", total: 0, successful: 0, failed: 0, latest_run_id: null, latest_status: null })).toBe("never");
    // A partial cell's runs live only on a non-active runner, so their prompt
    // version is unknown and current_total is necessarily 0. Falling through to
    // "outdated" would tell the operator to rerun a perfectly good run.
    expect(cellHistory({
      task: "x", contestant: "y", total: 1, successful: 1, failed: 0,
      current_total: 0, current_successful: 0,
      latest_run_id: "r", latest_status: "ok", partial: true,
    })).toBe("done");
    expect(cellHistory({
      task: "x", contestant: "y", total: 1, successful: 0, failed: 1,
      current_total: 0, current_successful: 0,
      latest_run_id: "r", latest_status: "model_error", partial: true,
    })).toBe("failed");
  });

  it("counts a partial cell's success so SELECT UNRUN cannot re-queue it", () => {
    // The run exists — it just lives on a runner we did not pull from. Skipping
    // completed work must not depend on whether we happened to pull it.
    expect(currentSuccessful({
      task: "x", contestant: "y", total: 1, successful: 1, failed: 0,
      current_total: 0, current_successful: 0,
      latest_run_id: "r", latest_status: "ok", partial: true,
    })).toBe(1);
    expect(cellHistory(cells[0])).toBe("done"); // 1 successful, 1 failed
    expect(cellHistory(cells[1])).toBe("failed");
    expect(cellHistory({ task: "x", contestant: "y", total: 1, successful: 1, failed: 0, current_prompt_version: "v2", current_total: 0, current_successful: 0, current_failed: 0, latest_run_id: "old", latest_status: "ok", latest_prompt_version: "v1" })).toBe("outdated");
  });
});

describe("pair toggling", () => {
  it("toggles a single pair in and out", () => {
    let s = togglePair(new Set(), "a", "m1");
    expect(s.has(pairKey("a", "m1"))).toBe(true);
    s = togglePair(s, "a", "m1");
    expect(s.has(pairKey("a", "m1"))).toBe(false);
  });
  it("sets a whole model row and a whole task column", () => {
    const row = setRow(new Set(), "m1", tasks, true);
    expect([...row].sort()).toEqual([pairKey("a", "m1"), pairKey("b", "m1")].sort());
    const col = setColumn(new Set(), "a", models, true);
    expect([...col].sort()).toEqual([pairKey("a", "m1"), pairKey("a", "m2")].sort());
    expect(setRow(row, "m1", tasks, false).size).toBe(0);
  });
});

describe("header tri-state stays in sync with the pair set", () => {
  it("derives none/some/all from selected cells", () => {
    expect(rowState(new Set(), "m1", tasks)).toBe("none");
    expect(rowState(new Set([pairKey("a", "m1")]), "m1", tasks)).toBe("some");
    expect(rowState(setRow(new Set(), "m1", tasks, true), "m1", tasks)).toBe("all");
    expect(columnState(setColumn(new Set(), "a", models, true), "a", models)).toBe("all");
    expect(allState(new Set([pairKey("a", "m1")]), tasks, models)).toBe("some");
  });
});

describe("header tri-state ignores pairs that cannot be queued", () => {
  const blocked = (task: string, contestant: string) => task === "b" && contestant === "m2";
  it("is all when every queueable cell is selected, and none when only blocked cells would remain", () => {
    const sel = new Set([pairKey("a", "m1"), pairKey("a", "m2"), pairKey("b", "m1")]);
    expect(allState(sel, tasks, models)).toBe("some");
    expect(allState(sel, tasks, models, blocked)).toBe("all");
    expect(columnState(new Set([pairKey("b", "m1")]), "b", models, blocked)).toBe("all");
    expect(rowState(new Set([pairKey("a", "m2")]), "m2", tasks, blocked)).toBe("all");
    expect(columnState(new Set(), "b", models, blocked)).toBe("none");
    expect(columnState(new Set(), "b", ["m2"], blocked)).toBe("none");
  });
});

describe("select-unrun helper", () => {
  it("selects pairs with no success and not active", () => {
    const s = unrunSelection(tasks, models, cells, queue);
    // a/m1 has a success -> excluded; b/m2 is active -> excluded.
    expect(s.has(pairKey("a", "m1"))).toBe(false);
    expect(s.has(pairKey("b", "m2"))).toBe(false);
    // b/m1 failed only, a/m2 never run -> both eligible.
    expect(s.has(pairKey("b", "m1"))).toBe(true);
    expect(s.has(pairKey("a", "m2"))).toBe(true);
  });

  it("does not treat another mode's history or queue as completed or active", () => {
    const modeCells: RunMatrixCell[] = [
      { task: "a", contestant: "m1", mode: "oneshot", total: 1, successful: 1, failed: 0, latest_run_id: "r", latest_status: "ok" },
    ];
    const modeQueue: QueueState = {
      running: null,
      pending: [{ id: "j", task: "a", contestant: "m1", mode: "oneshot", rep: 2, status: "pending", run_id: null, error: null, enqueued_iso: "" }],
      done: [], paused: null, counts: { pending: 1, done: 0, running: 0, total: 1 },
    };
    expect(unrunSelection(["a"], ["m1"], modeCells, modeQueue, "full"))
      .toEqual(new Set([pairKey("a", "m1")]));
    expect(activePairKeys(modeQueue, "full")).toEqual(new Set());
    expect(activePairKeys(modeQueue, "oneshot")).toEqual(new Set([pairKey("a", "m1")]));
  });
});

describe("task and matrix modes", () => {
  const task = (id: string, modes?: string[]): EvalTask => ({
    id, title: id, category: "modeling", difficulty: 1, rigidity: 3, modes,
  });
  const cell = (contestant: string, mode?: string): RunMatrixCell => ({
    task: "t", contestant, mode, total: 1, successful: 1, failed: 0,
    latest_run_id: null, latest_status: "ok",
  });

  it("defaults task support to full and oneshot", () => {
    expect(DEFAULT_TASK_MODES).toEqual(["full", "oneshot"]);
    expect(taskSupportsMode(task("legacy"), "full")).toBe(true);
    expect(taskSupportsMode(task("legacy"), "3d")).toBe(false);
    expect(taskSupportsMode(task("mesh", ["3d"]), "3d")).toBe(true);
    expect(taskSupportsMode(task("mesh", ["3d"]), "full")).toBe(false);
  });

  it("filters matrix cells by mode and defaults legacy cells to full", () => {
    const matrix = [cell("A", "full"), cell("B", "oneshot"), cell("C")];
    expect(cellsForMode(matrix, "full").map((x) => x.contestant).sort()).toEqual(["A", "C"]);
    expect(cellsForMode(matrix, "oneshot").map((x) => x.contestant)).toEqual(["B"]);
  });
});

describe("batch grouping", () => {
  it("groups a free-form selection by contestant for the backend batch API", () => {
    const selection = new Set([pairKey("a", "m1"), pairKey("b", "m1"), pairKey("a", "m2")]);
    expect(groupByContestant(selection)).toEqual([
      { contestant: "m1", tasks: ["a", "b"] },
      { contestant: "m2", tasks: ["a"] },
    ]);
  });
});

describe("runner paths and pair keys", () => {
  it("normalizes API and artifact paths", () => {
    expect(runnerPath("/api/tasks")).toBe("/api/dev/runner/api/tasks");
    expect(proxyArtifact("/runs/id/renders/hero.png")).toBe("/api/dev/runner/runs/id/renders/hero.png");
    expect(proxyArtifact(null)).toBeNull();
  });
  it("uses an unambiguous pair key that round-trips", () => {
    expect(pairKey("ab", "c")).not.toBe(pairKey("a", "bc"));
    expect(parsePairKey(pairKey("cabin-pond", "opencode/gpt-5.6"))).toEqual({ task: "cabin-pond", contestant: "opencode/gpt-5.6" });
  });
});

describe("effort <-> slug mapping", () => {
  it("strips any gateway think suffix and re-applies", () => {
    expect(stripThinkSuffix("sonnet-5/think-xhigh")).toBe("sonnet-5");
    expect(stripThinkSuffix("sonnet-5/think-max")).toBe("sonnet-5");
    expect(stripThinkSuffix("sonnet-5")).toBe("sonnet-5");
    // A non-suffix segment is left intact.
    expect(stripThinkSuffix("sonnet-5/oneshot")).toBe("sonnet-5/oneshot");
  });
  it("applies an effort, replacing an existing suffix", () => {
    expect(applyEffortToSlug("sonnet-5", "high")).toBe("sonnet-5/think-high");
    expect(applyEffortToSlug("sonnet-5/think-low", "max")).toBe("sonnet-5/think-max");
    expect(applyEffortToSlug("sonnet-5/think-high", "none")).toBe("sonnet-5");
  });
});

describe("effortSelectOptions", () => {
  const meta = (over: Partial<ReasoningMeta>): ReasoningMeta => ({
    supported_efforts: ["high", "medium", "low"],
    default_effort: null, default_enabled: null, supports_max_tokens: null, mandatory: false, ...over,
  });
  it("returns no options when the model can't reason", () => {
    expect(effortSelectOptions(null)).toEqual({ options: [], mandatory: false, defaultLevel: "none" });
  });
  it("prepends 'none' and defaults off for optional reasoning", () => {
    expect(effortSelectOptions(meta({}))).toEqual({
      options: ["none", "high", "medium", "low"], mandatory: false, defaultLevel: "none",
    });
  });
  it("omits 'none' and defaults on for mandatory reasoning", () => {
    expect(effortSelectOptions(meta({ mandatory: true, default_effort: "medium" }))).toEqual({
      options: ["high", "medium", "low"], mandatory: true, defaultLevel: "medium",
    });
  });
  it("falls back to the full gateway ladder when no efforts are advertised", () => {
    const result = effortSelectOptions(meta({ supported_efforts: [] }));
    expect(result.options).toEqual(["none", "max", "xhigh", "high", "medium", "low", "minimal"]);
  });
});

describe("pricePerMtok", () => {
  it("scales per-token USD to per-million and marks free/unknown", () => {
    expect(pricePerMtok("0.000003")).toBe("$3.00/M");
    expect(pricePerMtok("0.0000006")).toBe("$0.600/M");
    expect(pricePerMtok("0")).toBe("free");
    expect(pricePerMtok(null)).toBeNull();
    expect(pricePerMtok("nope")).toBeNull();
  });
});

it("sums runs per contestant across the matrix", () => {
  expect(runsByContestant(cells).get("m1")).toBe(3);
});

it("sums actual cost only for successful matrix runs", () => {
  const runs = [
    { run_id: "r1", task: "t1", slug: "m1", status: "ok", cost_usd: 0.12 },
    { run_id: "r2", task: "t1", slug: "m1", status: "ok", cost_usd: 0.08 },
    { run_id: "r3", task: "t1", slug: "m1", status: "model_error", cost_usd: 0.5 },
    { run_id: "r4", task: "t2", slug: "m1", status: "ok", cost_usd: null },
  ] as RunSummary[];

  const costs = doneCostByPair(runs);
  expect(costs.get(pairKey("t1", "m1"))).toBeCloseTo(0.2);
  expect(costs.has(pairKey("t2", "m1"))).toBe(false);
});

it("excludes successful costs from older prompt versions when current tasks are known", () => {
  const runs = [
    { run_id: "old", task: "t1", slug: "m1", status: "ok", cost_usd: 0.12, prompt_version: "v1" },
    { run_id: "new", task: "t1", slug: "m1", status: "ok", cost_usd: 0.08, prompt_version: "v2" },
  ] as RunSummary[];
  const taskVersions = [{ id: "t1", title: "T1", category: "scene", difficulty: 2, rigidity: 2, prompt_version: "v2" }] as EvalTask[];

  expect(doneCostByPair(runs, taskVersions).get(pairKey("t1", "m1"))).toBeCloseTo(0.08);
});

it("scopes successful cost totals to the selected mode", () => {
  const runs = [
    { run_id: "full", task: "t1", slug: "m1", status: "ok", cost_usd: 0.12, mode: "full" },
    { run_id: "one", task: "t1", slug: "m1", status: "ok", cost_usd: 0.08, mode: "oneshot" },
    { run_id: "legacy", task: "t1", slug: "m1", status: "ok", cost_usd: 0.03 },
  ] as RunSummary[];
  expect(doneCostByPair(runs, [], "full").get(pairKey("t1", "m1"))).toBeCloseTo(0.15);
  expect(doneCostByPair(runs, [], "oneshot").get(pairKey("t1", "m1"))).toBeCloseTo(0.08);
});

describe("model families", () => {
  const roster = [
    "gpt-5.6-terra",
    "gpt-5.6-terra/think-high",
    "opencode/gpt-5.6-terra",
    "sonnet-5",
    "sonnet-5/think-low",
  ];
  it("collapses harness and reasoning variants to one base-model family", () => {
    expect(modelFamily("gpt-5.6-terra")).toBe("gpt-5.6-terra");
    expect(modelFamily("gpt-5.6-terra/think-high")).toBe("gpt-5.6-terra");
    expect(modelFamily("opencode/gpt-5.6-terra")).toBe("gpt-5.6-terra");
    expect(modelFamily("sonnet-5/think-low")).toBe("sonnet-5");
  });
  it("finds every variant of a slug's family", () => {
    expect(familyMembers("gpt-5.6-terra/think-high", roster).sort()).toEqual(
      ["gpt-5.6-terra", "gpt-5.6-terra/think-high", "opencode/gpt-5.6-terra"].sort(),
    );
  });
  it("groups the roster by family preserving membership", () => {
    const groups = groupByFamily(roster);
    expect(groups.get("gpt-5.6-terra")).toHaveLength(3);
    expect(groups.get("sonnet-5")).toHaveLength(2);
  });
});

describe("scope state", () => {
  const models = ["gpt-5.6-terra", "gpt-5.6-terra/think-high", "sonnet-5"];
  const tasks = ["a", "b", "c"];
  it("is inactive by default and restricts nothing", () => {
    const s = emptyScope();
    expect(scopeActive(s)).toBe(false);
    expect(scopedModels(s, models)).toEqual(models);
    expect(scopedTasks(s, tasks)).toEqual(tasks);
  });
  it("scopes to a model family and back off via toggle detection", () => {
    const s = scopeToFamily("gpt-5.6-terra", models);
    expect(scopeActive(s)).toBe(true);
    expect(scopedModels(s, models)).toEqual(["gpt-5.6-terra", "gpt-5.6-terra/think-high"]);
    expect(scopedTasks(s, tasks)).toEqual(tasks); // task axis unrestricted
    expect(isFamilyScope(s, "gpt-5.6-terra/think-high", models)).toBe(true);
    expect(isFamilyScope(s, "sonnet-5", models)).toBe(false);
  });
  it("toggles individual models and tasks in and out of scope", () => {
    let s = toggleScopeModel(emptyScope(), "sonnet-5");
    expect(scopedModels(s, models)).toEqual(["sonnet-5"]);
    s = toggleScopeTask(s, "b");
    expect(scopedTasks(s, tasks)).toEqual(["b"]);
    s = toggleScopeModel(s, "sonnet-5");
    expect(scopedModels(s, models)).toEqual(models); // model axis back to unrestricted
    expect(scopedTasks(s, tasks)).toEqual(["b"]); // task scope untouched
  });
});

describe("task column filters", () => {
  const mk = (id: string, category: string, difficulty: number, rigidity: number): EvalTask =>
    ({ id, title: id, category, difficulty, rigidity });
  const tasks: EvalTask[] = [
    mk("t1", "modeling", 1, 3),
    mk("t2", "scene", 4, 5),
    mk("t3", "animation", 4, 2),
    mk("t4", "modeling", 5, 3),
  ];
  it("is inactive by default and passes everything", () => {
    const f = emptyTaskFilter();
    expect(taskFilterActive(f)).toBe(false);
    expect(filterTasks(tasks, f)).toHaveLength(4);
  });
  it("filters by difficulty (OR within a facet)", () => {
    let f = toggleFilterDifficulty(emptyTaskFilter(), 4);
    expect(filterTasks(tasks, f).map((t) => t.id)).toEqual(["t2", "t3"]);
    f = toggleFilterDifficulty(f, 5);
    expect(filterTasks(tasks, f).map((t) => t.id)).toEqual(["t2", "t3", "t4"]);
  });
  it("ANDs across facets: category AND rigidity", () => {
    let f = toggleFilterCategory(emptyTaskFilter(), "modeling");
    f = toggleFilterRigidity(f, 3);
    expect(filterTasks(tasks, f).map((t) => t.id)).toEqual(["t1", "t4"]);
    expect(taskMatchesFilter(tasks[1], f)).toBe(false); // scene, rigidity 5
  });
  it("toggling a value off restores it", () => {
    const f = toggleFilterCategory(toggleFilterCategory(emptyTaskFilter(), "scene"), "scene");
    expect(taskFilterActive(f)).toBe(false);
  });
  it("lists present categories in canonical then alpha order", () => {
    expect(taskCategories(tasks)).toEqual(["modeling", "scene", "animation"]);
  });
});

describe("scoped selection ops", () => {
  const models = ["gpt-5.6-terra", "gpt-5.6-terra/think-high", "sonnet-5"];
  const tasks = ["a", "b", "c"];
  const famScope: Scope = scopeToFamily("gpt-5.6-terra", models);
  it("column click reaches only in-scope models", () => {
    const sel = scopedSetColumn(new Set(), "a", famScope, models, true);
    expect([...sel].sort()).toEqual([
      pairKey("a", "gpt-5.6-terra"), pairKey("a", "gpt-5.6-terra/think-high"),
    ].sort());
    expect(sel.has(pairKey("a", "sonnet-5"))).toBe(false);
  });
  it("row click reaches only in-scope tasks", () => {
    const taskScope = toggleScopeTask(emptyScope(), "b");
    const sel = scopedSetRow(new Set(), "sonnet-5", taskScope, tasks, true);
    expect([...sel]).toEqual([pairKey("b", "sonnet-5")]);
  });
  it("select-all fills only the in-scope rectangle", () => {
    const keys = scopedAllKeys(famScope, tasks, models);
    expect(keys).toHaveLength(6); // 2 models x 3 tasks
    expect(keys.every((k) => !k.includes("sonnet-5"))).toBe(true);
  });
  it("select-unrun respects the scope", () => {
    const cellsLocal: RunMatrixCell[] = [
      { task: "a", contestant: "gpt-5.6-terra", total: 1, successful: 1, failed: 0, latest_run_id: "r", latest_status: "ok" },
    ];
    const sel = scopedUnrunSelection(famScope, tasks, models, cellsLocal, null);
    expect(sel.has(pairKey("a", "gpt-5.6-terra"))).toBe(false); // already successful
    expect(sel.has(pairKey("a", "sonnet-5"))).toBe(false); // out of scope
    expect(sel.has(pairKey("b", "gpt-5.6-terra/think-high"))).toBe(true);
  });
});

describe("task lifecycle filter", () => {
  const tasks = [
    { id: "a", title: "a", category: "scene", difficulty: 1, rigidity: 3 },
    { id: "b", title: "b", category: "scene", difficulty: 1, rigidity: 3, status: "archived" },
    { id: "c", title: "c", category: "scene", difficulty: 1, rigidity: 3, status: "calibration" },
  ] as EvalTask[];
  it("hides archived/calibration by default and shows them via the toggle", () => {
    expect(filterTasks(tasks, emptyTaskFilter()).map((t) => t.id)).toEqual(["a"]);
    expect(filterTasks(tasks, toggleShowRetired(emptyTaskFilter())).map((t) => t.id)).toEqual(["a", "b", "c"]);
  });
});

describe("fleet results", () => {
  const run = (run_id: string, extra: Partial<RunSummary> = {}): RunSummary => ({
    run_id, task: "t", model: null, slug: null, status: "ok", done_declared: true, tool_calls: 1,
    cost_usd: 0, cached_tokens: null, tokens_in: null, tokens_out: null, has_hero: true, published: false, ...extra,
  });

  it("targets a named runner and keeps existing query strings", () => {
    expect(runnerPath("api/runs", "renderbox-hub")).toBe("/api/dev/runner/api/runs?bench_runner=renderbox-hub");
    expect(proxyArtifact("runs/x/a.png?v=1", "a b")).toBe("/api/dev/runner/runs/x/a.png?v=1&bench_runner=a%20b");
    expect(runnerPath("api/runs", null)).toBe("/api/dev/runner/api/runs");
  });

  it("dedupes by run id, prefers the local console copy, newest first", () => {
    const merged = mergeFleetRuns([
      { id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run("a__s__r1__20261116-010000"), run("b__s__r1__20261115-090000", { published: true })] },
      { id: "local", name: "Local", url: "http://127.0.0.1:8766", runs: [run("b__s__r1__20261115-090000"), run("c__s__r1__20261114-000000")] },
    ]);
    expect(merged.map((r) => r.run_id)).toEqual(["a__s__r1__20261116-010000", "b__s__r1__20261115-090000", "c__s__r1__20261114-000000"]);
    const shared = merged[1];
    expect(shared.runner_id).toBe("local");
    expect(shared.held_by).toEqual(["Local", "Renderbox"]);
    expect(shared.published).toBe(false); // the acting (local) copy's state, not the remote one
    expect(merged[0]).toMatchObject({ runner_id: "hub", held_by: ["Renderbox"] });
  });

  it("routes jobs to the non-loopback holder, local only when nothing else holds the run", () => {
    const merged = mergeFleetRuns([
      { id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run("a__s__r1__20261116-010000")] },
      { id: "local", name: "Local", url: "http://127.0.0.1:8766", runs: [run("a__s__r1__20261116-010000"), run("c__s__r1__20261114-000000")] },
    ]);
    const byId = new Map(merged.map((r) => [r.run_id, r]));
    expect(byId.get("a__s__r1__20261116-010000")!.runner_id).toBe("local"); // actions act locally...
    expect(jobRunnerFor(byId.get("a__s__r1__20261116-010000")!)).toEqual({ id: "hub", name: "Renderbox", local: false }); // ...jobs do not
    expect(jobRunnerFor(byId.get("c__s__r1__20261114-000000")!)).toEqual({ id: "local", name: "Local", local: true });
  });

  it("offers RESUME only on the runner whose own listing says it can resume the run", () => {
    const id = "a__s__r1__20261116-010000";
    const merged = mergeFleetRuns([
      { id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run(id, { resumable: true, resume_count: 1 })] },
      // The dev PC holds only a synced copy, which its console never calls resumable.
      { id: "local", name: "Local", url: "http://127.0.0.1:8766", runs: [run(id, { resumable: false }), run("c__s__r1__20261114-000000", { resumable: true })] },
    ]);
    const byId = new Map(merged.map((r) => [r.run_id, r]));
    expect(resumeTarget(byId.get(id)!)).toEqual({ id: "hub", name: "Renderbox" });
    expect(byId.get(id)).toMatchObject({ resumable: true, resume_count: 1 });
    expect(resumeTarget(byId.get("c__s__r1__20261114-000000")!)).toEqual({ id: "local", name: "Local" });
    expect(resumeTarget(mergeFleetRuns([{ id: "hub", name: "A", url: "https://x", runs: [run("d__s__r1__20261110-000000")] }])[0])).toBeNull();
  });
});

describe("limit markers", () => {
  const run = (run_id: string, extra: Partial<RunSummary> = {}): RunSummary => ({
    run_id, task: "t", model: null, slug: null, status: "ok", done_declared: false, tool_calls: 1,
    cost_usd: 0, cached_tokens: null, tokens_in: null, tokens_out: null, has_hero: true, published: false, ...extra,
  });

  it("names the limit a run hit and shows working time against it", () => {
    const base = { model_time_s: 1830, time_limit_s: 1800, tool_call_limit: 150, tool_calls: 90, duration_s: 2225 };
    expect(limitInfo({ ...base, stop_reason: "time" })).toEqual({
      marker: "OUT OF TIME", working: "31 / 30 min", calls: "90 / 150 calls", total: "37 min total with capture",
    });
    expect(limitInfo({ ...base, stop_reason: "tool_calls", tool_calls: 150 }).marker).toBe("OUT OF TOOL CALLS");
    const done = limitInfo({ ...base, stop_reason: "done" });
    expect(done.marker).toBeNull();
    expect(done.working).toBe("31 / 30 min"); // the time line shows for every run that recorded it
    expect(hitLimit({ stop_reason: "time" })).toBe(true);
    expect(hitLimit({ stop_reason: "done" })).toBe(false);
  });

  it("describes a failed FINISH attempt in one line", () => {
    expect(lastAttemptNote({})).toBeNull();
    expect(lastAttemptNote({ last_resume_outcome: { outcome: "ok", rolled_back: false, at: null } })).toBeNull();
    expect(lastAttemptNote({ last_resume_outcome: { outcome: "crash", rolled_back: true, at: null } })).toContain("rolled back");
    expect(lastAttemptNote({ last_resume_outcome: { outcome: "model_error", rolled_back: false, at: null } })).toContain("carries on");
  });

  it("shows nothing it was not told (a runner too old to report the fields)", () => {
    expect(limitInfo({})).toEqual({ marker: null, working: null, calls: null, total: null });
    expect(limitInfo({ model_time_s: 600 }).working).toBe("10 min");
  });

  it("says whether a limit-stopped run can be finished, and why not", () => {
    const id = "a__s__r1__20261116-010000";
    const merged = mergeFleetRuns([
      // the maker's own listing says why it cannot be finished; the dev PC's synced copy cannot know
      { id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run(id, { stop_reason: "time", resume_blocker: "its transcript predates model-call records" })] },
      { id: "local", name: "Local", url: "http://127.0.0.1:8766", runs: [run(id, { stop_reason: "time", synced_from: "hub" })] },
    ]);
    expect(finishState(merged[0])).toEqual({ can: false, reason: "its transcript predates model-call records" });
    const offline = mergeFleetRuns([{ id: "local", name: "Local", url: "http://127.0.0.1:8766", runs: [run(id, { stop_reason: "time", synced_from: "hub" })] }]);
    expect(finishState(offline[0])).toMatchObject({ can: false });
    expect((finishState(offline[0]) as { reason: string }).reason).toContain("Made on hub");
    const ok = mergeFleetRuns([{ id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run(id, { stop_reason: "time", resumable: true })] }]);
    expect(finishState(ok[0])).toEqual({ can: true, runner: "Renderbox" });
  });

  it("names a runner too old to finish runs, by the missing resumable field and nothing else", () => {
    const id = "a__s__r1__20261116-010000";
    // an old console's row has no `resumable` at all; the dev PC's synced copy has it (false)
    const oldRow = run(id);
    const merged = mergeFleetRuns([
      { id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [oldRow] },
      { id: "local", name: "Local", url: "http://127.0.0.1:8766", runs: [run(id, { stop_reason: "time", synced_from: "hub", resumable: false })] },
    ]);
    expect(olderHolder(merged[0])).toMatchObject({ id: "hub", name: "Renderbox" });
    const state = finishState(merged[0]) as { can: false; reason: string };
    expect(state.can).toBe(false);
    expect(state.reason).toBe("Renderbox runs an older version that cannot finish runs yet; it can finish this after it updates");
    expect(unfinishableReason(merged[0])).toBe(state.reason);
    // a current console that simply cannot finish it is not "older": its own reason (or the generic one) stands
    const current = mergeFleetRuns([
      { id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run(id, { stop_reason: "time", resumable: false })] },
    ]);
    expect(olderHolder(current[0])).toBeNull();
    expect((finishState(current[0]) as { reason: string }).reason).toBe("No runner offers to finish it");
    // only runs that stopped at a limit get a reason
    expect(unfinishableReason(mergeFleetRuns([{ id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run(id, { stop_reason: "done" })] }])[0])).toBeNull();
    expect(unfinishableReason(mergeFleetRuns([{ id: "hub", name: "Renderbox", url: "https://x/hub/r/renderbox", runs: [run(id, { stop_reason: "time", resumable: true })] }])[0])).toBeNull();
  });
});

describe("contestantWriteTarget", () => {
  const local = { id: "loc", url: "http://127.0.0.1:8765" };
  const remote = { id: "hub", url: "https://runner.example.invalid/hub/r/x" };

  it("writes to the local console and syncs a remote active runner", () => {
    expect(contestantWriteTarget([remote, local], "hub")).toEqual({ writeTo: "loc", syncActive: true, fallback: false });
  });

  it("needs no sync when the local console is active", () => {
    expect(contestantWriteTarget([remote, local], "loc")).toEqual({ writeTo: "loc", syncActive: false, fallback: false });
  });

  it("falls back to the active runner when no local console is registered", () => {
    expect(contestantWriteTarget([remote], "hub")).toEqual({ writeTo: null, syncActive: false, fallback: true });
  });

  it("uses the default (local) console when nothing is registered", () => {
    expect(contestantWriteTarget([], null)).toEqual({ writeTo: null, syncActive: false, fallback: false });
  });
});

describe("spendByProvider", () => {
  const now = new Date("2026-11-16T12:00:00Z");
  it("splits spend by route, all-time and month-to-date, with budgets", () => {
    const s = spendByProvider([
      { run_id: "a__x__r1__20261115-100000", cost_usd: 2, provider_route: "anthropic" },
      { run_id: "b__x__r1__20261030-100000", cost_usd: 5, provider_route: "anthropic" },
      { run_id: "c__x__r1__20261101-000000", cost_usd: 1.5, provider_route: "openai", started_at: "2026-10-31T23:59:00+00:00" },
      { run_id: "d__x__r1__20261116-000000", cost_usd: null, provider_route: "openai", tokens_in: 1200, tokens_out: 40 },
      { run_id: "e__x__r1__20260705-000000", cost_usd: 0.25, provider_route: null },
    ], now);
    expect(s.month).toBe("2026-11");
    const by = Object.fromEntries(s.providers.map((p) => [p.route, p]));
    expect(by.anthropic).toMatchObject({ runs: 2, totalUsd: 7, monthRuns: 1, monthUsd: 2, budgetUsd: 100 });
    // started_at wins over the run_id stamp; the null-cost run is counted as unpriced.
    expect(by.openai).toMatchObject({ runs: 2, totalUsd: 1.5, monthRuns: 1, monthUsd: 0, unpriced: 1, budgetUsd: 100 });
    expect(by.openrouter).toMatchObject({ runs: 1, totalUsd: 0.25, budgetUsd: null });
    expect(s.totalUsd).toBeCloseTo(8.75);
    expect(s.monthUsd).toBeCloseTo(2);
  });
  it("counts a run that never got a billed response as $0, not unpriced", () => {
    const s = spendByProvider([
      { run_id: "a__x__r1__20261111-100000", cost_usd: null, provider_route: "anthropic", tokens_in: null, tokens_out: null },
      { run_id: "b__x__r1__20261111-110000", cost_usd: null, provider_route: "anthropic", tokens_in: 0, tokens_out: 0 },
      { run_id: "c__x__r1__20261112-100000", cost_usd: null, provider_route: "anthropic", tokens_in: 4_600_000, tokens_out: 92_000 },
    ], now);
    const anthropic = s.providers.find((p) => p.route === "anthropic");
    expect(anthropic).toMatchObject({ runs: 3, totalUsd: 0, unpriced: 1 });
  });
  it("lists budgeted routes even with no runs", () => {
    expect(spendByProvider([], now).providers.map((p) => p.route).sort()).toEqual(["anthropic", "openai"]);
  });
  it("splits a route's spend per named key with each key's own allowance", () => {
    const s = spendByProvider([
      { run_id: "a__x__r1__20261115-100000", cost_usd: 2, provider_route: "anthropic" },
      { run_id: "b__x__r1__20261116-100000", cost_usd: 3, provider_route: "anthropic", provider_key: { id: "default", name: "Anthropic" } },
      { run_id: "c__x__r1__20261116-110000", cost_usd: 7, provider_route: "anthropic", provider_key: { id: "anthropic-200-ab12cd", name: "Anthropic 200" } },
      // The same named key on another runner has another id: still one key.
      { run_id: "d__x__r1__20261116-120000", cost_usd: 1, provider_route: "anthropic", provider_key: { id: "anthropic-200-ff0000", name: "anthropic 200" } },
    ], now, { anthropic: 100, openai: 100 }, {
      anthropic: [
        { id: "default", name: "Anthropic main", allowance_usd: null },
        { id: "anthropic-200-ab12cd", name: "Anthropic 200", allowance_usd: 200 },
      ],
    });
    const anthropic = s.providers.find((p) => p.route === "anthropic")!;
    expect(anthropic.keys.map((k) => [k.name, k.monthUsd, k.budgetUsd])).toEqual([
      ["Anthropic main", 5, 100],
      ["Anthropic 200", 8, 200],
    ]);
    expect(anthropic).toMatchObject({ runs: 4, monthUsd: 13, budgetUsd: 300 });
  });
  it("lists a new key with its allowance before it has any runs", () => {
    const s = spendByProvider([], now, { anthropic: 100 }, { anthropic: [{ id: "k-1", name: "Anthropic 200", allowance_usd: 200 }] });
    const anthropic = s.providers.find((p) => p.route === "anthropic")!;
    expect(anthropic.keys.map((k) => [k.name, k.monthUsd, k.budgetUsd])).toEqual([["default key", 0, 100], ["Anthropic 200", 0, 200]]);
  });
  it("merges key slots from several runners by id and name", () => {
    const merged = mergeKeySlots([
      { routes: { anthropic: { slots: [{ id: "default", name: "Anthropic", allowance_usd: null }, { id: "a", name: "Anthropic 200", allowance_usd: 200 }] } } },
      null,
      { routes: { anthropic: { slots: [{ id: "default", name: "Anthropic", allowance_usd: 100 }] } } },
    ]);
    expect(merged.anthropic).toEqual([
      { id: "default", name: "Anthropic", allowance_usd: 100 },
      { id: "a", name: "Anthropic 200", allowance_usd: 200 },
    ]);
  });
  it("dates runs from the run_id stamp when started_at is missing", () => {
    expect(runStartedAt({ run_id: "t__s__r1__20261116-081500" })?.toISOString()).toBe("2026-11-16T08:15:00.000Z");
    expect(runStartedAt({ run_id: "no-stamp" })).toBeNull();
  });
});

describe("queueReadPath", () => {
  it("asks for the newest finished jobs plus a batch's own, or everything for SHOW ALL", () => {
    expect(queueReadPath()).toBe("api/queue?done=0");
    expect(queueReadPath({ recent: 5 })).toBe("api/queue?done=5");
    expect(queueReadPath({ recent: 5, doneSince: "2026-11-29T10:00:00.000Z" })).toBe("api/queue?done=5&done_since=2026-11-29T10%3A00%3A00.000Z");
    expect(queueReadPath({ full: true, recent: 5 })).toBe("api/queue");
  });
});

describe("fleetFromListings", () => {
  const summary = (run_id: string) => ({ run_id, task: "t", model: null, slug: "m", status: "ok", done_declared: true } as never);
  it("builds the same cards as listing each runner directly, named by the page's registry", () => {
    const runners = [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766" }];
    const listings = [
      { id: "hub", name: "server name", url: "https://hub.example/hub/r/x", reachable: true, runs: [summary("a__m__r1__20261129-100000"), { junk: true }] },
      { id: "loc", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766", reachable: false, runs: [] },
    ];
    const { runs, down } = fleetFromListings(listings, runners);
    expect(runs).toEqual(mergeFleetRuns([{ ...runners[0], runs: [summary("a__m__r1__20261129-100000")] }]));
    expect(runs[0].held_by).toEqual(["Renderbox (hub)"]);
    expect(down).toEqual(["Local"]);
  });
});


describe("homeJobRunner (MAKE SPLAT target)", () => {
  const run = (holders: { id: string; name: string; loopback: boolean }[]) => ({ run_id: "r", runner_id: "hub", held_by: [], holders } as never);
  it("uses the runner that made the run while it holds it, else the remote holder", () => {
    const local = { id: "loc", name: "Local", loopback: true };
    const both = [{ id: "hub", name: "Renderbox", loopback: false }, { id: "loc", name: "local", loopback: true }];
    expect(homeJobRunner(run(both), local)).toEqual({ id: "loc", name: "Local", local: true });
    expect(homeJobRunner(run([{ id: "hub", name: "Renderbox", loopback: false }]), local)).toEqual({ id: "hub", name: "Renderbox", local: false });
    expect(homeJobRunner(run(both), null)).toEqual({ id: "hub", name: "Renderbox", local: false });
  });
});
