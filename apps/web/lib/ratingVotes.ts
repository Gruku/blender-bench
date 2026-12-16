import "server-only";
/**
 * User intent (ruling 2026-11-23): votes cast between runs that sit on opposite sides of a
 * BREAKING prompt change are not comparable, so they must not feed Bradley–Terry ratings.
 * This is the single function that decides it; every standings caller reads votes through it.
 * The raw vote log is never rewritten (append-only) — exclusion is a read-time filter.
 */
import { splitVotesByCompatibility } from "./promptCompat";
import type { RunSummary } from "./runsData";
import { loadBreakingTable } from "./tasksData";
import { listVotes, type VoteRecord } from "./votesData";

type RunVersionSource = Pick<RunSummary, "id" | "promptVersionRecorded">;

export function splitRatingVotes(
  runs: readonly RunVersionSource[],
  votes: VoteRecord[] = listVotes(),
  table = loadBreakingTable(),
): { compatible: VoteRecord[]; excluded: VoteRecord[] } {
  return splitVotesByCompatibility(votes, new Map(runs.map((r) => [r.id, r.promptVersionRecorded])), table);
}

/** Votes that may feed ratings: everything except pairs that cross a breaking prompt change. */
export function listRatingVotes(runs: readonly RunVersionSource[], votes?: VoteRecord[]): VoteRecord[] {
  return splitRatingVotes(runs, votes).compatible;
}
