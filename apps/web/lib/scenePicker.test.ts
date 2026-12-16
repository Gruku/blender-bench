// User intent: the scene picker's list logic (search, filters, internal scenes kept apart, sorts) is pinned so the Sandbox
// and Gallery pickers cannot drift apart.
import { describe, expect, it } from "vitest";
import {
  NO_FILTERS,
  categoryCounts,
  filtersActive,
  matchesQuery,
  moveActive,
  pickHeroRun,
  sortScenes,
  toggled,
  viewScenes,
  type SceneEntry,
} from "./scenePicker";

const e = (id: string, over: Partial<SceneEntry> = {}): SceneEntry => ({
  id, title: id, category: "modeling", runs: 1, status: "active", animated: false, deliverable: "scene", thumb: null, lqip: null, newest: "", ...over,
});

const scenes = [
  e("chest", { title: "Stylized treasure chest prop", runs: 6, category: "props", deliverable: "glb", newest: "20261101" }),
  e("village", { title: "Abandoned village", runs: 20, category: "environments", newest: "20261120" }),
  e("otter", { title: "Otter swim", runs: 3, category: "animation", animated: true, newest: "20261130" }),
  e("old-cube", { title: "Old cube", runs: 9, status: "archived", newest: "20260101" }),
  e("cal-1", { title: "Calibration one", runs: 4, status: "calibration" }),
  e("engine4d-fan", { title: "engine4d-fan", runs: 2, status: "untracked", category: "" }),
];

describe("matchesQuery", () => {
  it("needs every word, across title, id and category, ignoring case", () => {
    expect(matchesQuery(scenes[0], "TREASURE chest")).toBe(true);
    expect(matchesQuery(scenes[0], "props chest")).toBe(true);
    expect(matchesQuery(scenes[0], "chest village")).toBe(false);
    expect(matchesQuery(scenes[0], "  ")).toBe(true);
  });
});

describe("viewScenes", () => {
  it("lists active scenes only by default, and says how many are kept out", () => {
    const v = viewScenes(scenes, NO_FILTERS, "runs");
    expect(v.flat.map((s) => s.id)).toEqual(["village", "chest", "otter"]);
    expect(v.hiddenInternal).toBe(3);
    expect(v.internalTotal).toBe(3);
  });

  it("groups internal scenes under their own headings, after the active ones, when asked", () => {
    const v = viewScenes(scenes, { ...NO_FILTERS, showInternal: true }, "runs");
    expect(v.groups.map((g) => g.key)).toEqual(["main", "calibration", "archived", "untracked"]);
    expect(v.groups[3].label).toMatch(/NO TASK FILE/);
    expect(v.flat.map((s) => s.id).slice(-3)).toEqual(["cal-1", "old-cube", "engine4d-fan"]);
    expect(v.hiddenInternal).toBe(0);
  });

  it("keeps the current scene visible even when it is internal and the toggle is off", () => {
    const v = viewScenes(scenes, NO_FILTERS, "runs", "old-cube");
    expect(v.groups.map((g) => g.key)).toEqual(["main", "archived"]);
    expect(v.hiddenInternal).toBe(2);
  });

  it("filters by category, animated, deliverable and the matchup check", () => {
    expect(viewScenes(scenes, { ...NO_FILTERS, categories: ["props", "animation"] }, "az").flat.map((s) => s.id)).toEqual(["otter", "chest"]);
    expect(viewScenes(scenes, { ...NO_FILTERS, animatedOnly: true }, "az").flat.map((s) => s.id)).toEqual(["otter"]);
    expect(viewScenes(scenes, { ...NO_FILTERS, deliverables: ["glb"] }, "az").flat.map((s) => s.id)).toEqual(["chest"]);
    // Both deliverables ticked is the same as none.
    expect(viewScenes(scenes, { ...NO_FILTERS, deliverables: ["glb", "scene"] }, "az").shown).toBe(3);
    const withMatch = scenes.map((s) => ({ ...s, matchup: s.id === "village" }));
    expect(viewScenes(withMatch, { ...NO_FILTERS, matchOnly: true }, "az").flat.map((s) => s.id)).toEqual(["village"]);
  });

  it("searches internal scenes only when they are shown", () => {
    expect(viewScenes(scenes, { ...NO_FILTERS, query: "engine4d" }, "az").shown).toBe(0);
    expect(viewScenes(scenes, { ...NO_FILTERS, query: "engine4d", showInternal: true }, "az").flat.map((s) => s.id)).toEqual(["engine4d-fan"]);
  });
});

describe("sortScenes", () => {
  it("sorts by runs, A-Z and newest, with a stable title tiebreak", () => {
    expect(sortScenes(scenes.slice(0, 3), "runs").map((s) => s.id)).toEqual(["village", "chest", "otter"]);
    expect(sortScenes(scenes.slice(0, 3), "az").map((s) => s.id)).toEqual(["village", "otter", "chest"]);
    expect(sortScenes(scenes.slice(0, 3), "newest").map((s) => s.id)).toEqual(["otter", "village", "chest"]);
    expect(sortScenes([e("b", { runs: 2 }), e("a", { runs: 2 })], "runs").map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("MOST RUNS is runs desc then id (the sandbox stepper order), even when titles sort the other way", () => {
    const list = [e("zeta", { title: "Alpha", runs: 2 }), e("alpha", { title: "Zulu", runs: 2 }), e("mid", { title: "Mid", runs: 9 })];
    expect(sortScenes(list, "runs").map((s) => s.id)).toEqual(["mid", "alpha", "zeta"]);
    expect(viewScenes(list, NO_FILTERS, "runs").flat.map((s) => s.id)).toEqual(["mid", "alpha", "zeta"]);
  });
});

describe("helpers", () => {
  it("counts categories biggest first and drops blanks", () => {
    expect(categoryCounts(scenes)).toEqual([
      { category: "modeling", count: 2 }, { category: "animation", count: 1 }, { category: "environments", count: 1 }, { category: "props", count: 1 },
    ]);
  });
  it("tells whether a filter narrows the list (the internal toggle does not)", () => {
    expect(filtersActive(NO_FILTERS)).toBe(false);
    expect(filtersActive({ ...NO_FILTERS, showInternal: true })).toBe(false);
    expect(filtersActive({ ...NO_FILTERS, query: " x " })).toBe(true);
    expect(filtersActive({ ...NO_FILTERS, deliverables: ["scene"] })).toBe(true);
  });
  it("toggles list membership and clamps the active index", () => {
    expect(toggled(["a"], "b")).toEqual(["a", "b"]);
    expect(toggled(["a", "b"], "a")).toEqual(["b"]);
    expect(moveActive(0, -1, 5)).toBe(0);
    expect(moveActive(4, 1, 5)).toBe(4);
    expect(moveActive(1, 3, 5)).toBe(4);
    expect(moveActive(-1, 1, 5)).toBe(0);
    expect(moveActive(0, 1, 0)).toBe(-1);
  });
});

describe("pickHeroRun", () => {
  const run = (id: string, status: string, doneDeclared: boolean, renderFiles: string[]) => ({ id, status, doneDeclared, renderFiles });
  it("prefers the newest ok+done run with a render, then any ok, then any render", () => {
    expect(pickHeroRun([run("a", "error", false, ["h.png"]), run("b", "ok", false, ["h.png"]), run("c", "ok", true, ["h.png"])])?.id).toBe("c");
    expect(pickHeroRun([run("a", "error", false, ["h.png"]), run("b", "ok", false, ["h.png"])])?.id).toBe("b");
    expect(pickHeroRun([run("a", "error", false, ["h.png"])])?.id).toBe("a");
    expect(pickHeroRun([run("a", "ok", true, [])])).toBeNull();
  });
});
