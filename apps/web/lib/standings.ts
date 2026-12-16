import "server-only";
import { aggregate, type AggregateRow, type RunSummary } from "./runsData";
import { fitBT } from "./bradleyTerry";
import type { VoteRecord } from "./votesData";
import { VOTE_FLOOR } from "./voteFloor";

/** A leaderboard row: aggregate stats plus its BT rating and decisive-vote count. */
export type StandingRow = AggregateRow & {
  rating: number | null;
  votes: number;
  /** True until the contestant has at least VOTE_FLOOR contested games. */
  provisional: boolean;
};

/**
 * Merge aggregate stats with Bradley–Terry ratings and per-contestant decisive
 * vote counts, sorted by rating (null last), then done-rate, then run count.
 * "Decisive" = winner a|b (ties and both_bad don't count toward the votes column).
 */
export function buildStandings(
  runs: RunSummary[],
  votes: VoteRecord[],
): { rows: StandingRow[]; totalVotes: number; decisiveVotes: number } {
  const { rows } = aggregate(runs);
  const runIndex = new Map(runs.map((r) => [r.id, r.contestant]));
  const ratings = fitBT(votes, runIndex);

  const decisive = votes.filter((v) => v.winner === "a" || v.winner === "b");
  const votesByContestant = new Map<string, number>();
  for (const v of decisive) {
    for (const id of [v.run_a, v.run_b]) {
      const c = runIndex.get(id);
      if (c) votesByContestant.set(c, (votesByContestant.get(c) ?? 0) + 1);
    }
  }

  const out: StandingRow[] = rows.map((r) => {
    const votes = votesByContestant.get(r.contestant) ?? 0;
    return {
      ...r,
      rating: ratings.get(r.contestant) ?? null,
      votes,
      provisional: votes < VOTE_FLOOR,
    };
  });
  out.sort((a, b) => {
    const ra = a.rating ?? -Infinity;
    const rb = b.rating ?? -Infinity;
    return Number(a.provisional) - Number(b.provisional) || rb - ra || b.doneRate - a.doneRate || b.runs - a.runs;
  });

  return { rows: out, totalVotes: votes.length, decisiveVotes: decisive.length };
}

/**
 * Competition ranking by BT rating (1-based; equal ratings share a rank; a null
 * rating is unranked → null). Pure over `{contestant, rating}` rows so the vote
 * reveal reuses the leaderboard's fit instead of duplicating it.
 */
export function rankByRating(
  rows: { contestant: string; rating: number | null; provisional?: boolean }[],
): Map<string, number | null> {
  const ranked = rows.filter((r) => r.rating !== null && !r.provisional);
  const ranks = new Map<string, number | null>();
  for (const row of rows) {
    if (row.rating === null || row.provisional) {
      ranks.set(row.contestant, null);
      continue;
    }
    const higher = ranked.filter((r) => r.rating! > row.rating!).length;
    ranks.set(row.contestant, higher + 1);
  }
  return ranks;
}
