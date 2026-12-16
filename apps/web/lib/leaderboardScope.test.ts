// User intent: pin the Animation board's scope: native animated tasks and animated versions are in; scene tasks are out; the
// overall board ("all") keeps every run, animated versions included.
import { describe, expect, it } from "vitest";
import { animationScopeCounts, parseBoardScope, runsInScope, votesInScope } from "./leaderboardScope";
import { buildStandings } from "./standings";
import type { RunSummary } from "./runsData";
import type { VoteRecord } from "./votesData";

const r = (id: string, task: string, variant = false) => ({ id, task, variant: variant ? ({ kind: "animate" } as never) : null });
const runs = [r("a1", "cabin"), r("a2", "cabin"), r("o1", "otter-shake"), r("v1", "cabin~animate", true), r("v2", "cabin~animate", true), r("w1", "brig~animate")];
const animated = new Set(["otter-shake", "cabin~animate"]);

describe("leaderboard scope", () => {
  it("parses the URL: a known task wins, scope=animation is the Animation board, anything else is all", () => {
    const known = new Set(["cabin", "otter-shake"]);
    expect(parseBoardScope({ task: "cabin", scope: "animation" }, known)).toEqual({ kind: "task", task: "cabin" });
    expect(parseBoardScope({ scope: "animation" }, known)).toEqual({ kind: "animation" });
    expect(parseBoardScope({ task: "nope" }, known)).toEqual({ kind: "all" });
    expect(parseBoardScope({}, known)).toEqual({ kind: "all" });
  });

  it("the Animation board holds native animated tasks and animated versions (even one the task list does not know), no scene tasks", () => {
    expect(runsInScope(runs, { kind: "animation" }, animated).map((x) => x.id)).toEqual(["o1", "v1", "v2", "w1"]);
  });

  it("the overall board keeps every run, animated versions included", () => {
    expect(runsInScope(runs, { kind: "all" }, animated)).toHaveLength(6);
  });

  it("a task scope is that task only, a variant task included", () => {
    expect(runsInScope(runs, { kind: "task", task: "cabin~animate" }, animated).map((x) => x.id)).toEqual(["v1", "v2"]);
  });

  it("keeps a vote only when both of its runs are in scope", () => {
    const votes = [{ run_a: "v1", run_b: "v2" }, { run_a: "a1", run_b: "a2" }, { run_a: "o1", run_b: "v1" }];
    expect(votesInScope(votes, runsInScope(runs, { kind: "animation" }, animated))).toEqual([votes[0], votes[2]]);
  });

  it("counts animated tasks, animated versions and runs for the button", () => {
    expect(animationScopeCounts(runs, animated)).toEqual({ tasks: 3, versions: 2, runs: 4 });
  });
});

describe("ratings from the scoped votes", () => {
  const run = (id: string, task: string, contestant: string, variant = false) => ({
    id, task, contestant, mode: "full", status: "ok", doneDeclared: true, costUsd: 1, toolCalls: 10, turns: 5, durationS: 60, tokensIn: 1, tokensOut: 1,
    variant: variant ? { kind: "animate" } : null,
  }) as unknown as RunSummary;
  const vote = (task: string, a: string, b: string, winner: "a" | "b"): VoteRecord => ({ ts: "t", task, run_a: a, run_b: b, winner, rater: "x", session: "s", presented_order: "ab", is_repeat: false, is_side_swap: false }) as VoteRecord;
  // native animated task: B beats A; animated version of a scene task: A beats B (more often); a scene task: A beats B.
  const all = [
    run("n-A", "otter-shake", "A"), run("n-B", "otter-shake", "B"),
    run("v-A", "cabin~animate", "A", true), run("v-B", "cabin~animate", "B", true),
    run("s-A", "cabin", "A"), run("s-B", "cabin", "B"),
  ];
  const votes = [
    vote("otter-shake", "n-A", "n-B", "b"),
    ...Array.from({ length: 5 }, () => vote("cabin~animate", "v-A", "v-B", "a")),
    ...Array.from({ length: 3 }, () => vote("cabin", "s-A", "s-B", "b")),
  ];
  const rating = (rows: { contestant: string; rating: number | null }[], c: string) => rows.find((x) => x.contestant === c)!.rating!;

  it("the Animation board rates from votes on native animated tasks and animated versions only", () => {
    const scoped = runsInScope(all, { kind: "animation" }, new Set(["otter-shake"]));
    const { rows, decisiveVotes } = buildStandings(scoped, votesInScope(votes, scoped));
    expect(decisiveVotes).toBe(6); // 1 native + 5 variant, the 3 scene votes stay out
    expect(rating(rows, "A")).toBeGreaterThan(rating(rows, "B")); // 5 for A vs 1 for B
  });

  it("the overall board counts animated-version votes like any task", () => {
    const withVariants = buildStandings(all, votes);
    const withoutVariants = buildStandings(all.filter((r) => !r.variant), votes.filter((v) => v.task !== "cabin~animate"));
    expect(withVariants.decisiveVotes).toBe(9);
    expect(withoutVariants.decisiveVotes).toBe(4);
    // without the 5 variant votes B leads (4 wins vs 0); with them A catches up: the variant votes moved the overall rating
    expect(rating(withVariants.rows, "A") - rating(withVariants.rows, "B")).toBeGreaterThan(rating(withoutVariants.rows, "A") - rating(withoutVariants.rows, "B"));
  });
});
