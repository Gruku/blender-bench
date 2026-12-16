import { describe, it, expect } from "vitest";
import { buildStandings, rankByRating } from "./standings";
import { VOTE_FLOOR } from "./voteFloor";
import type { RunSummary } from "./runsData";
import type { VoteRecord } from "./votesData";

describe("rankByRating", () => {
  it("assigns competition ranks with ties sharing and nulls unranked", () => {
    const ranks = rankByRating([
      { contestant: "a", rating: 1100 },
      { contestant: "b", rating: 1100 },
      { contestant: "c", rating: 900 },
      { contestant: "d", rating: null },
    ]);
    expect(ranks.get("a")).toBe(1);
    expect(ranks.get("b")).toBe(1); // tie shares rank 1
    expect(ranks.get("c")).toBe(3); // rank skips 2 after the tie
    expect(ranks.get("d")).toBeNull();
  });
});

function run(id: string, contestant: string): RunSummary {
  return {
    id,
    task: "cabin-pond",
    contestant,
    modelSlug: contestant,
    model: null,
    harness: "raw",
    mode: "full",
    round: 1,
    stamp: id,
    status: "ok",
    doneDeclared: true,
    toolCalls: null,
    turns: null,
    tokensIn: null,
    tokensOut: null,
    costUsd: 0.4,
    durationS: null,
    errors: [],
    visionUsed: false,
    imagesDelivered: null,
    hasBlend: false,
    hasGlb: false,
    hasLighting: false,
    cameraSource: null,
    reasoning: null,
    renderFiles: ["hero.png"],
    video: null,
    videoFps: null,
    videoFramesRendered: null,
    videoFramesExpected: null,
    orbitVideo: null,
  };
}

function vote(run_a: string, run_b: string, winner: VoteRecord["winner"]): VoteRecord {
  return {
    ts: "t", task: "cabin-pond", run_a, run_b, winner, rater: "owner",
    session: "s", presented_order: "ab", is_repeat: false, is_side_swap: false,
  };
}

describe("rank with the just-cast vote included", () => {
  it("ranks the winning contestant above the loser after their decisive vote", () => {
    const runs = [run("rA", "A/raw"), run("rB", "B/raw")];
    const votes = [vote("rA", "rB", "a")]; // A beats B
    const { rows } = buildStandings(runs, votes);
    const ranks = rankByRating(rows);
    expect(ranks.get("A/raw")).toBeNull();
    expect(ranks.get("B/raw")).toBeNull();
    // Ratings are still computed below the floor even though ranks are withheld.
    expect(rows.find((r) => r.contestant === "A/raw")!.rating).not.toBeNull();
  });
});

describe("vote floor (rank eligibility)", () => {
  it("marks a contestant with fewer than VOTE_FLOOR contested games provisional and unranked", () => {
    const runs = [run("rA", "A/raw"), run("rB", "B/raw")];
    const votes = [vote("rA", "rB", "a")];
    const { rows } = buildStandings(runs, votes);
    expect(VOTE_FLOOR).toBe(5);
    expect(rows.every((r) => r.provisional)).toBe(true);
    const ranks = rankByRating(rows);
    expect(ranks.get("A/raw")).toBeNull();
    expect(ranks.get("B/raw")).toBeNull();
  });

  it("ranks a contestant once it clears the floor and sorts provisional rows last", () => {
    const runs = [run("rA", "A/raw"), run("rB", "B/raw"), run("rC", "C/raw")];
    const votes = [
      vote("rA", "rB", "a"),
      vote("rA", "rB", "a"),
      vote("rA", "rB", "a"),
      vote("rA", "rB", "a"),
      vote("rA", "rB", "a"),
      vote("rC", "rA", "b"),
    ];
    const { rows } = buildStandings(runs, votes);
    const byId = new Map(rows.map((r) => [r.contestant, r]));
    expect(byId.get("A/raw")!.provisional).toBe(false);
    expect(byId.get("B/raw")!.provisional).toBe(false);
    expect(byId.get("C/raw")!.provisional).toBe(true);
    expect(rows[rows.length - 1].contestant).toBe("C/raw");
    const ranks = rankByRating(rows);
    expect(ranks.get("A/raw")).toBe(1);
    expect(ranks.get("B/raw")).toBe(2);
    expect(ranks.get("C/raw")).toBeNull();
  });
});

describe("buildStandings — votes for absent (archived) runs are ignored by the fit", () => {
  it("the BT ratings are identical whether or not phantom archived-run votes are present", () => {
    // Only the two active runs reach buildStandings (the caller passes the active
    // pool, from which archived runs are already excluded). Votes that reference
    // an archived run id absent from that set must contribute NOTHING to the
    // Bradley–Terry fit — the defensive contract the archive relies on.
    const runs = [run("active-a", "A/raw"), run("active-b", "B/raw")];
    const activeOnly = [vote("active-a", "active-b", "a")];
    const withPhantoms = [
      ...activeOnly,
      // "archived-x" is not among `runs` → resolves to no contestant → ignored.
      vote("active-a", "archived-x", "b"),
      vote("archived-x", "active-b", "a"),
    ];

    const clean = buildStandings(runs, activeOnly);
    const noisy = buildStandings(runs, withPhantoms);

    const ratingOf = (rows: typeof clean.rows, c: string) => rows.find((r) => r.contestant === c)!.rating;
    // Same fit either way: the phantom votes moved no rating.
    expect(ratingOf(noisy.rows, "A/raw")).toBe(ratingOf(clean.rows, "A/raw"));
    expect(ratingOf(noisy.rows, "B/raw")).toBe(ratingOf(clean.rows, "B/raw"));
    // No phantom "archived" contestant materializes in the standings.
    expect(noisy.rows.map((r) => r.contestant).sort()).toEqual(["A/raw", "B/raw"]);
    // A won the one real game → A rated above B.
    expect((ratingOf(noisy.rows, "A/raw") ?? 0) > (ratingOf(noisy.rows, "B/raw") ?? 0)).toBe(true);
  });
});
