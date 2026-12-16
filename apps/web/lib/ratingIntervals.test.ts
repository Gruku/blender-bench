import { describe, expect, it } from "vitest";
import { bootstrapIntervals, domainPct, halfWidth, intervalDomain, MIN_VOTES_FOR_INTERVAL } from "./ratingIntervals";
import { fitBT } from "./bradleyTerry";
import type { VoteRecord } from "./votesData";

const vote = (a: string, b: string, winner: VoteRecord["winner"]): VoteRecord => ({
  ts: "2026-12-01T00:00:00Z", task: "t", run_a: a, run_b: b, winner, rater: "r", session: "s",
  presented_order: "ab", is_repeat: false, is_side_swap: false,
});
const index = new Map([["ra", "A"], ["rb", "B"], ["rc", "C"]]);

function manyVotes(n: number): VoteRecord[] {
  const out: VoteRecord[] = [];
  for (let i = 0; i < n; i++) {
    out.push(vote("ra", "rb", i % 4 === 0 ? "b" : "a"), vote("rb", "rc", i % 3 === 0 ? "b" : "a"), vote("ra", "rc", "a"));
  }
  return out;
}

describe("bootstrapIntervals", () => {
  it("gives nothing under the vote minimum", () => {
    expect(bootstrapIntervals([vote("ra", "rb", "a")], index).size).toBe(0);
    expect(MIN_VOTES_FOR_INTERVAL).toBeGreaterThan(1);
  });

  it("is deterministic and contains the point rating", () => {
    const votes = manyVotes(8);
    const point = fitBT(votes, index);
    const one = bootstrapIntervals(votes, index, point);
    const two = bootstrapIntervals(votes, index, point);
    expect([...one]).toEqual([...two]);
    for (const [c, i] of one) {
      const p = point.get(c)!;
      expect(i.lo).toBeLessThanOrEqual(p);
      expect(i.hi).toBeGreaterThanOrEqual(p);
    }
    expect(one.size).toBe(3);
  });

  it("narrows as votes accumulate", () => {
    const few = bootstrapIntervals(manyVotes(3), index).get("A")!;
    const lots = bootstrapIntervals(manyVotes(40), index).get("A")!;
    expect(halfWidth(lots)).toBeLessThan(halfWidth(few));
  });

  it("ignores both_bad and self-games", () => {
    const votes = [...manyVotes(2), vote("ra", "ra", "a"), vote("ra", "rb", "both_bad")];
    expect(bootstrapIntervals(votes, index).size).toBe(3);
  });
});

describe("interval helpers", () => {
  it("builds one padded domain over every end", () => {
    const [lo, hi] = intervalDomain([
      { rating: 1500, interval: { lo: 1430, hi: 1570 } },
      { rating: null },
      { rating: 1620, interval: null },
    ]);
    expect(lo).toBeLessThanOrEqual(1430);
    expect(hi).toBeGreaterThanOrEqual(1620);
    expect(intervalDomain([{ rating: null }])).toEqual([1400, 1600]);
  });

  it("clamps positions to the track", () => {
    expect(domainPct(1500, [1400, 1600])).toBe(50);
    expect(domainPct(1000, [1400, 1600])).toBe(0);
    expect(domainPct(2000, [1400, 1600])).toBe(100);
  });
});
