// Verifies the compatibility-epoch model: epochs, pairability, grouping, unknown versions, and vote splitting.
import { describe, it, expect } from "vitest";
import { epochOf, pairable, judge, groupByEpoch, normalizeBreaking, splitVotesByCompatibility } from "./promptCompat";

describe("epochOf", () => {
  it("counts breaking versions <= the version, numerically (v10 > v9)", () => {
    expect(epochOf(["v2"], "v1")).toBe(0);
    expect(epochOf(["v2"], "v2")).toBe(1);
    expect(epochOf(["v2"], "v3")).toBe(1);
    expect(epochOf(["v2", "v10"], "v9")).toBe(1);
    expect(epochOf(["v2", "v10"], "v10")).toBe(2);
  });
  it("is 0 for everything when there is no list", () => {
    expect(epochOf([], "v7")).toBe(0);
    expect(epochOf([], null)).toBe(0);
  });
  it("puts a run with no recorded version in epoch 0", () => {
    expect(epochOf(["v2"], null)).toBe(0);
    expect(epochOf(["v2"], "weird")).toBe(0);
  });
});

describe("pairable / judge", () => {
  it("goldfish: v1 and v2 do not pair across the breaking v2", () => {
    expect(pairable(["v2"], "v1", "v2")).toBe(false);
    expect(judge(["v2"], "v1", "v2")).toBe("breaking");
    expect(pairable(["v2"], "v2", "v3")).toBe(true);
    expect(judge(["v2"], "v2", "v3")).toBe("compatible");
    expect(judge(["v2"], "v2", "v2")).toBe("same");
  });
  it("no list means every version pairs, including unknown", () => {
    expect(pairable([], "v1", "v5")).toBe(true);
    expect(pairable([], null, "v5")).toBe(true);
  });
  it("with a breaking marker an unrecorded run is epoch 0 and so only pairs with epoch 0", () => {
    expect(pairable(["v2"], null, "v1")).toBe(true);
    expect(pairable(["v2"], null, "v2")).toBe(false);
  });
});

describe("groupByEpoch / normalizeBreaking", () => {
  it("buckets by epoch ascending", () => {
    const runs = [{ v: "v3" }, { v: "v1" }, { v: null }, { v: "v2" }];
    const g = groupByEpoch(runs, ["v2"], (r) => r.v);
    expect([...g.keys()]).toEqual([0, 1]);
    expect(g.get(0)).toHaveLength(2);
    expect(g.get(1)).toHaveLength(2);
  });
  it("drops invalid entries, dedupes and sorts", () => {
    expect(normalizeBreaking(["v10", "v2", "x", "v2", " v3 "])).toEqual(["v2", "v3", "v10"]);
    expect(normalizeBreaking(undefined)).toEqual([]);
  });
});

describe("splitVotesByCompatibility", () => {
  const versions = new Map<string, string | null>([["g1", "v1"], ["g2", "v2"], ["g3", "v3"], ["c1", "v1"], ["c2", "v2"]]);
  const vote = (task: string, a: string, b: string) => ({ task, run_a: a, run_b: b });
  it("excludes votes across a breaking boundary and keeps the rest", () => {
    const votes = [vote("goldfish", "g1", "g2"), vote("goldfish", "g2", "g3"), vote("cube", "c1", "c2"), vote("goldfish", "g1", "gone")];
    const { compatible, excluded } = splitVotesByCompatibility(votes, versions, { goldfish: ["v2"] });
    expect(excluded).toEqual([votes[0]]);
    expect(compatible).toHaveLength(3);
  });
});
