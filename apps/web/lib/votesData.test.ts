import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendVote, listVotes, votesPerRun, type VoteRecord } from "./votesData";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-votes-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function vote(over: Partial<VoteRecord>): VoteRecord {
  return {
    ts: "2026-07-14T00:00:00Z",
    task: "cabin-pond",
    run_a: "runA",
    run_b: "runB",
    winner: "a",
    rater: "owner",
    session: "s1",
    presented_order: "ab",
    is_repeat: false,
    is_side_swap: false,
    ...over,
  };
}

describe("appendVote / listVotes", () => {
  it("round-trips appended votes in order, creating the file", () => {
    appendVote(vote({ winner: "a" }), dir);
    appendVote(vote({ winner: "tie" }), dir);
    const votes = listVotes(dir);
    expect(votes).toHaveLength(2);
    expect(votes[0].winner).toBe("a");
    expect(votes[1].winner).toBe("tie");
  });

  it("returns [] when no votes file exists yet", () => {
    expect(listVotes(dir)).toEqual([]);
  });

  it("skips malformed lines", () => {
    appendVote(vote({}), dir);
    fs.appendFileSync(path.join(dir, "votes.jsonl"), "not json\n{}\n", "utf8");
    expect(listVotes(dir)).toHaveLength(1);
  });

  it("round-trips the tiered-voting fields and keeps legacy lines valid (web-launch-017)", () => {
    // A legacy line with no dimension fields, written by hand as older code would.
    fs.appendFileSync(
      path.join(dir, "votes.jsonl"),
      JSON.stringify({
        ts: "old", task: "cabin-pond", run_a: "rA", run_b: "rB", winner: "a",
        rater: "owner", session: "s", presented_order: "ab", is_repeat: false, is_side_swap: false,
      }) + "\n",
      "utf8",
    );
    appendVote(vote({ winner: "b", dimension: "light" }), dir); // lens vote
    appendVote(vote({ winner: "a", dimensions: { light: "a", comp: "tie" } }), dir); // chips

    const votes = listVotes(dir);
    expect(votes).toHaveLength(3);
    expect(votes[0].dimension).toBeUndefined(); // legacy stays valid, no dimension
    expect(votes[1].dimension).toBe("light");
    expect(votes[2].dimensions).toEqual({ light: "a", comp: "tie" });
  });
});

describe("votesPerRun", () => {
  it("tallies w/l/t and excludes both_bad", () => {
    const tally = votesPerRun([
      vote({ winner: "a", run_a: "x", run_b: "y" }),
      vote({ winner: "b", run_a: "x", run_b: "y" }),
      vote({ winner: "tie", run_a: "x", run_b: "y" }),
      vote({ winner: "both_bad", run_a: "x", run_b: "y" }),
    ]);
    expect(tally.get("x")).toEqual({ w: 1, l: 1, t: 1 });
    expect(tally.get("y")).toEqual({ w: 1, l: 1, t: 1 });
  });
});
