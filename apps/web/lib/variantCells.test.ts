// User intent: pin which animated-variant matrix cells can be queued, so none is queued without a source to start from.
import { describe, expect, it } from "vitest";
import { pairKey, type FleetRun } from "./evalWorkspace";
import { pruneBlockedVariants, sourceHolders, sourceRunnerIds, variantPairBlock, type VariantPairContext } from "./variantCells";

const run = (task: string, slug: string, over: Partial<FleetRun> = {}) => ({ run_id: `${task}__${slug}`, task, slug, status: "ok", ...over }) as FleetRun;
const ranOn = (r: FleetRun) => (r.run_id.includes("@hub") ? "hub" : "local");
const tasks = [
  { id: "chest", status: "active" }, { id: "chest~animate", status: "active", variant: "animate", base_task: "chest" },
  { id: "old", status: "archived" }, { id: "old~animate", status: "archived", variant: "animate", base_task: "old" },
];
const ctx = (runs: FleetRun[], targetKeys: string[] = [], extra: Partial<VariantPairContext> = {}): VariantPairContext => ({
  tasks, holders: sourceHolders(runs, ranOn), targetKeys, labelFor: (key) => (key === "hub" ? "Renderbox" : "Local"), ...extra,
});
const sel = (...keys: string[]) => new Set(keys);

describe("sourceHolders", () => {
  it("lists the runners holding a finished base run of each model, ignoring failed and variant runs", () => {
    const holders = sourceHolders([run("chest", "sonnet-5"), run("chest", "sonnet-5", { run_id: "chest__sonnet-5@hub" }), run("chest", "glm", { status: "model_error" }), run("chest~animate", "sonnet-5", { variant: "animate" })], ranOn);
    expect([...holders.get(pairKey("chest", "sonnet-5"))!].sort()).toEqual(["hub", "local"]);
    expect(holders.has(pairKey("chest", "glm"))).toBe(false);
    expect(holders.has(pairKey("chest~animate", "sonnet-5"))).toBe(false);
  });
});

describe("variantPairBlock", () => {
  it("allows a variant whose base is selected for the same model", () => {
    expect(variantPairBlock("chest~animate", "sonnet-5", sel(pairKey("chest", "sonnet-5"), pairKey("chest~animate", "sonnet-5")), ctx([]))).toBeNull();
  });
  it("allows a variant with a finished source, and blocks one without, naming what to do", () => {
    expect(variantPairBlock("chest~animate", "sonnet-5", sel(), ctx([run("chest", "sonnet-5")]))).toBeNull();
    expect(variantPairBlock("chest~animate", "glm", sel(pairKey("chest", "sonnet-5")), ctx([run("chest", "sonnet-5")]))).toMatch(/no finished chest run by glm to animate: select the chest cell too/);
  });
  it("blocks when only a runner that is not a launch target holds the source", () => {
    const runs = [run("chest", "sonnet-5", { run_id: "chest__sonnet-5@hub" })];
    expect(variantPairBlock("chest~animate", "sonnet-5", sel(), ctx(runs, ["local"]))).toBe("Renderbox holds its source run: add that runner as a launch target");
    expect(variantPairBlock("chest~animate", "sonnet-5", sel(), ctx(runs, ["local", "hub"]))).toBeNull();
  });
  it("blocks an archived variant, and says nothing about plain tasks", () => {
    expect(variantPairBlock("old~animate", "m", sel(), ctx([run("old", "m")]))).toMatch(/archived/);
    expect(variantPairBlock("chest", "m", sel(), ctx([]))).toBeNull();
  });
});

describe("pruneBlockedVariants", () => {
  it("drops variant pairs stranded by a deselected base, keeps everything else", () => {
    const selection = sel(pairKey("chest~animate", "m"), pairKey("chest", "other"), pairKey("chest~animate", "other"));
    const { kept, dropped } = pruneBlockedVariants(selection, ctx([]));
    expect(dropped).toBe(1);
    expect([...kept].sort()).toEqual([pairKey("chest", "other"), pairKey("chest~animate", "other")].sort());
  });
});

describe("sourceRunnerIds", () => {
  it("maps holder keys to runner ids for the split, and is null for plain tasks", () => {
    const holders = sourceHolders([run("chest", "m", { run_id: "chest__m@hub" })], ranOn);
    expect([...sourceRunnerIds("chest~animate", "m", tasks, holders, (key) => (key === "hub" ? "hub-id" : null))!]).toEqual(["hub-id"]);
    expect(sourceRunnerIds("chest", "m", tasks, holders, () => "x")).toBeNull();
  });
});
