import { describe, it, expect } from "vitest";
import {
  DIMENSIONS,
  isVoteDimension,
  isVerdict,
  parseDimensions,
  voteDimension,
  overallVotes,
  dimensionGames,
  lensForTokens,
  type VoteDimension,
} from "./dimensions";
import type { VoteRecord } from "./votesData";

function vote(over: Partial<VoteRecord>): VoteRecord {
  return {
    ts: "t", task: "cabin-pond", run_a: "runA", run_b: "runB", winner: "a",
    rater: "owner", session: "s", presented_order: "ab", is_repeat: false, is_side_swap: false,
    ...over,
  };
}

describe("dimension guards", () => {
  it("accepts the six dimensions and rejects anything else", () => {
    expect(DIMENSIONS.map((d) => d.key)).toEqual(["light", "comp", "model", "mtrl", "render", "adhr"]);
    for (const d of DIMENSIONS) expect(isVoteDimension(d.key)).toBe(true);
    expect(isVoteDimension("adhr")).toBe(true); // sixth dimension (adherence)
    expect(isVoteDimension("overall")).toBe(false);
    expect(isVoteDimension("bogus")).toBe(false);
    expect(isVoteDimension(3)).toBe(false);
  });
  it("accepts a/b/tie verdicts only", () => {
    expect(isVerdict("a")).toBe(true);
    expect(isVerdict("tie")).toBe(true);
    expect(isVerdict("both_bad")).toBe(false);
    expect(isVerdict(null)).toBe(false);
  });
});

describe("parseDimensions", () => {
  it("keeps valid pairs and drops unknown keys / bad verdicts", () => {
    expect(parseDimensions({ light: "a", comp: "tie", bogus: "a", model: "nope" })).toEqual({
      light: "a",
      comp: "tie",
    });
  });
  it("returns undefined for empty / non-object / all-invalid input", () => {
    expect(parseDimensions({})).toBeUndefined();
    expect(parseDimensions({ bogus: "a" })).toBeUndefined();
    expect(parseDimensions(null)).toBeUndefined();
    expect(parseDimensions([])).toBeUndefined();
    expect(parseDimensions("light")).toBeUndefined();
  });
});

describe("voteDimension / overallVotes (back-compat)", () => {
  it("treats a missing dimension as overall", () => {
    expect(voteDimension(vote({}))).toBe("overall");
    expect(voteDimension(vote({ dimension: "light" }))).toBe("light");
  });
  it("overallVotes keeps legacy + explicit-overall and drops lens votes", () => {
    const votes = [
      vote({ winner: "a" }), // legacy, no dimension
      vote({ winner: "b", dimension: "overall" }),
      vote({ winner: "a", dimension: "light" }), // lens
    ];
    const kept = overallVotes(votes);
    expect(kept).toHaveLength(2);
    expect(kept.every((v) => voteDimension(v) === "overall")).toBe(true);
  });
});

describe("dimensionGames", () => {
  it("combines lens votes and chip verdicts for a dimension", () => {
    const votes = [
      vote({ winner: "a", dimension: "light" }), // lens vote for light
      vote({ winner: "b", dimensions: { light: "tie", comp: "a" } }), // chips
      vote({ winner: "a" }), // overall, no light signal
    ];
    const light = dimensionGames(votes, "light");
    expect(light).toHaveLength(2);
    expect(light[0].winner).toBe("a"); // lens vote as-is
    expect(light[1].winner).toBe("tie"); // chip verdict becomes the winner
    // comp only has the one chip
    expect(dimensionGames(votes, "comp")).toHaveLength(1);
    expect(dimensionGames(votes, "comp")[0].winner).toBe("a");
    // model has nothing
    expect(dimensionGames(votes, "model")).toHaveLength(0);
  });
});

describe("lensForTokens", () => {
  it("is deterministic for the same token pair", () => {
    const a = lensForTokens("tok-a", "tok-b");
    const b = lensForTokens("tok-a", "tok-b");
    expect(a).toBe(b);
  });

  it("fires on ~1 in 5 pairs and spreads across the six dimensions", () => {
    const counts: Record<string, number> = { light: 0, comp: 0, model: 0, mtrl: 0, render: 0, adhr: 0 };
    let lensed = 0;
    const N = 20000;
    for (let i = 0; i < N; i++) {
      const l = lensForTokens(`a-${i}-${i * 7}`, `b-${i * 13}-${i}`);
      if (l) {
        lensed++;
        counts[l]++;
      }
    }
    const rate = lensed / N;
    expect(rate).toBeGreaterThan(0.15);
    expect(rate).toBeLessThan(0.25);
    // each dimension gets a meaningful share of the lens rounds (~20% each)
    for (const d of DIMENSIONS) {
      const share = counts[d.key] / lensed;
      expect(share).toBeGreaterThan(0.12);
      expect(share).toBeLessThan(0.3);
    }
  });

  it("returns a valid dimension or null", () => {
    const seen = new Set<VoteDimension | null>();
    for (let i = 0; i < 200; i++) seen.add(lensForTokens(`x${i}`, `y${i}`));
    for (const v of seen) {
      if (v !== null) expect(isVoteDimension(v)).toBe(true);
    }
  });
});
