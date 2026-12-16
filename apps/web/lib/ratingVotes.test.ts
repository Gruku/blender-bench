// Verifies votes across a breaking prompt change are excluded from ratings and others are kept.
import { describe, it, expect } from "vitest";
import { splitRatingVotes } from "./ratingVotes";
import type { VoteRecord } from "./votesData";

const vote = (task: string, run_a: string, run_b: string): VoteRecord => ({
  ts: "t", task, run_a, run_b, winner: "a", rater: "o", session: "s", presented_order: "ab", is_repeat: false, is_side_swap: false,
});

describe("splitRatingVotes", () => {
  const runs = [
    { id: "g1", promptVersionRecorded: "v1" }, { id: "g2", promptVersionRecorded: "v2" },
    { id: "g3", promptVersionRecorded: "v2" }, { id: "c1", promptVersionRecorded: "v1" }, { id: "c2", promptVersionRecorded: "v5" },
  ];
  it("excludes only cross-epoch votes", () => {
    const votes = [vote("goldfish", "g1", "g2"), vote("goldfish", "g2", "g3"), vote("cube", "c1", "c2")];
    const { compatible, excluded } = splitRatingVotes(runs, votes, { goldfish: ["v2"] });
    expect(excluded.map((v) => [v.run_a, v.run_b])).toEqual([["g1", "g2"]]);
    expect(compatible).toHaveLength(2);
  });
});
