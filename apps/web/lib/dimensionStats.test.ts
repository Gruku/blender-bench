import { describe, it, expect } from "vitest";
import { buildDimensionStandings } from "./dimensionStats";
import { buildStandings } from "./standings";
import { overallVotes } from "./dimensions";
import type { RunSummary } from "./runsData";
import type { VoteRecord } from "./votesData";

function run(id: string, contestant: string): RunSummary {
  return {
    id, task: "cabin-pond", contestant, modelSlug: contestant, model: null, harness: "raw", mode: "full",
    round: 1, stamp: id, status: "ok", doneDeclared: true, toolCalls: null, turns: null,
    tokensIn: null, tokensOut: null, costUsd: 0.4, durationS: null, errors: [],
    visionUsed: false, imagesDelivered: null, hasBlend: false, hasGlb: false, hasLighting: false,
    cameraSource: null, reasoning: null, renderFiles: ["hero.png"], video: null, videoFps: null,
    videoFramesRendered: null, videoFramesExpected: null, orbitVideo: null,
  };
}

function vote(over: Partial<VoteRecord>): VoteRecord {
  return {
    ts: "t", task: "cabin-pond", run_a: "rA", run_b: "rB", winner: "a", rater: "owner",
    session: "s", presented_order: "ab", is_repeat: false, is_side_swap: false, ...over,
  };
}

const runs = [run("rA", "A/raw"), run("rB", "B/raw")];

describe("buildDimensionStandings", () => {
  it("fits each dimension from its lens votes + chip verdicts", () => {
    const votes = [
      // B wins LIGHTING via a lens round (winner b) …
      vote({ winner: "b", dimension: "light" }),
      // … and again via a chip on an overall vote
      vote({ winner: "a", dimensions: { light: "b" } }),
    ];
    const boards = buildDimensionStandings(runs, votes);
    const light = boards.find((b) => b.key === "light")!;
    expect(light.rows[0].contestant).toBe("B/raw"); // B tops the lighting ladder
    expect(light.rows).toHaveLength(2);
    // dimensions with no games render empty
    expect(boards.find((b) => b.key === "mtrl")!.rows).toEqual([]);
  });

  it("returns six boards, one per dimension, empty on no votes", () => {
    const boards = buildDimensionStandings(runs, []);
    expect(boards.map((b) => b.key)).toEqual(["light", "comp", "model", "mtrl", "render", "adhr"]);
    expect(boards.every((b) => b.rows.length === 0)).toBe(true);
  });

  it("marks a dimension contestant provisional below the floor and ranked at/above it", () => {
    const votes = [
      vote({ winner: "a", dimension: "light" }),
      vote({ winner: "a", dimension: "light" }),
      vote({ winner: "a", dimension: "light" }),
      vote({ winner: "a", dimension: "light" }),
      vote({ winner: "a", dimension: "light" }),
    ];
    const light = buildDimensionStandings(runs, votes).find((b) => b.key === "light")!;
    const a = light.rows.find((r) => r.contestant === "A/raw")!;
    const b = light.rows.find((r) => r.contestant === "B/raw")!;
    expect(a.provisional).toBe(false);
    expect(b.provisional).toBe(false);
  });

  it("keeps a single-game dimension contestant provisional", () => {
    const votes = [vote({ winner: "a", dimension: "comp" })];
    const comp = buildDimensionStandings(runs, votes).find((b) => b.key === "comp")!;
    expect(comp.rows.every((r) => r.provisional)).toBe(true);
  });
});

describe("overall ladder isolation", () => {
  it("is unaffected by lens votes and chip verdicts", () => {
    const base = [vote({ winner: "a" }), vote({ winner: "a" })]; // A beats B on overall

    // Same overall games, but now polluted with lens votes (B wins) and chips.
    const polluted = [
      vote({ winner: "a", dimensions: { light: "b", comp: "b" } }),
      vote({ winner: "a", dimensions: { model: "b" } }),
      vote({ winner: "b", dimension: "light" }), // lens — must be excluded
      vote({ winner: "b", dimension: "comp" }), // lens — must be excluded
      vote({ winner: "b", dimension: "model" }), // lens — must be excluded
    ];

    const baseRows = buildStandings(runs, overallVotes(base)).rows;
    const pollutedRows = buildStandings(runs, overallVotes(polluted)).rows;

    const rating = (rows: typeof baseRows, c: string) => rows.find((r) => r.contestant === c)!.rating;
    expect(rating(pollutedRows, "A/raw")).toBe(rating(baseRows, "A/raw"));
    expect(rating(pollutedRows, "B/raw")).toBe(rating(baseRows, "B/raw"));
    // A still on top despite all the dimension noise favoring B
    expect(pollutedRows[0].contestant).toBe("A/raw");
  });
});
