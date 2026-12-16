import { describe, it, expect } from "vitest";
import { fitBT } from "./bradleyTerry";
import type { VoteRecord } from "./votesData";

function vote(winner: VoteRecord["winner"], run_a = "rA", run_b = "rB"): VoteRecord {
  return {
    ts: "t",
    task: "task",
    run_a,
    run_b,
    winner,
    rater: "owner",
    session: "s",
    presented_order: "ab",
    is_repeat: false,
    is_side_swap: false,
  };
}

// runIndex maps run ids to contestant labels.
const AB = new Map([
  ["rA", "A"],
  ["rB", "B"],
]);

describe("fitBT", () => {
  it("ranks the stronger contestant higher (A beats B 3:1)", () => {
    const votes = [vote("a"), vote("a"), vote("a"), vote("b")];
    const r = fitBT(votes, AB);
    expect(r.get("A")).not.toBeNull();
    expect(r.get("B")).not.toBeNull();
    expect(r.get("A")!).toBeGreaterThan(r.get("B")!);
  });

  it("gives equal ratings anchored at 1500 for symmetric ties", () => {
    const r = fitBT([vote("tie"), vote("tie")], AB);
    expect(r.get("A")).toBe(r.get("B"));
    expect(r.get("A")).toBe(1500); // geomean-normalized to the anchor, equal strengths
  });

  it("rates a contestant with zero games as null", () => {
    const index = new Map([...AB, ["rC", "C"]]);
    const r = fitBT([vote("a")], index);
    expect(r.get("C")).toBeNull();
    expect(r.get("A")).not.toBeNull();
  });

  it("returns all-null when only both_bad votes are cast (excluded from fit)", () => {
    const r = fitBT([vote("both_bad"), vote("both_bad")], AB);
    expect(r.get("A")).toBeNull();
    expect(r.get("B")).toBeNull();
  });

  it("balances a symmetric split (A beats B and B beats A equally) to 1500 each", () => {
    const r = fitBT([vote("a"), vote("b")], AB);
    expect(r.get("A")).toBe(1500);
    expect(r.get("B")).toBe(1500);
  });

  it("anchors the mean of ranked contestants at 1500", () => {
    const votes = [vote("a"), vote("a"), vote("a"), vote("b")];
    const r = fitBT(votes, AB);
    const mean = (r.get("A")! + r.get("B")!) / 2;
    expect(mean).toBeCloseTo(1500, 0); // symmetric geomean normalization → mean = anchor
  });

  it("keeps a lopsided 5:0 sweep to a sane, non-negative spread (damping)", () => {
    // Unregularized, a 5:0 sweep implies an infinite strength ratio and drove
    // the old display to ~3880 / negative. The prior caps it near ±208.
    const votes = Array.from({ length: 5 }, () => vote("a"));
    const r = fitBT(votes, AB);
    const a = r.get("A")!;
    const b = r.get("B")!;
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(0); // no negative ratings
    expect(a - 1500).toBeCloseTo(1500 - b, 0); // symmetric about the anchor
    expect(a - 1500).toBeGreaterThan(150);
    expect(a - 1500).toBeLessThan(300);
  });

  it("damping fades as real games accumulate (wider spread with more one-sided data)", () => {
    const spread = (n: number) => {
      const r = fitBT(Array.from({ length: n }, () => vote("a")), AB);
      return r.get("A")! - r.get("B")!;
    };
    // More decisive one-sided games → the prior's relative weight shrinks and the
    // fitted spread grows monotonically (toward, but never reaching, the MLE).
    expect(spread(20)).toBeGreaterThan(spread(5));
    expect(spread(100)).toBeGreaterThan(spread(20));
  });

  it("stays non-negative across realistic one-sided datasets of any size", () => {
    for (const n of [1, 2, 5, 25, 100, 500, 5000]) {
      const r = fitBT(Array.from({ length: n }, () => vote("a")), AB);
      expect(r.get("A")!).toBeGreaterThan(0);
      expect(r.get("B")!).toBeGreaterThan(0);
    }
  });
});
