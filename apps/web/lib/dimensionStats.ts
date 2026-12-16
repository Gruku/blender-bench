import { fitBT } from "./bradleyTerry";
import { DIMENSIONS, dimensionGames, type VoteDimension } from "./dimensions";
import { VOTE_FLOOR } from "./voteFloor";
import type { VoteRecord } from "./votesData";
import type { RunSummary } from "./runsData";

/**
 * Per-dimension Bradley-Terry standings for the leaderboard's "BY DIMENSION"
 * section (web-launch-017). Each dimension is fit independently over its own
 * games (lens votes + chip verdicts); the overall ladder is untouched. Reuses
 * the same fitBT + anchored-display as the main ladder.
 */

export type DimStandingRow = { contestant: string; rating: number; provisional: boolean };
export type DimStanding = { key: VoteDimension; label: string; rows: DimStandingRow[] };

export function buildDimensionStandings(runs: RunSummary[], votes: VoteRecord[]): DimStanding[] {
  const runIndex = new Map(runs.map((r) => [r.id, r.contestant]));
  return DIMENSIONS.map(({ key, label }) => {
    const games = dimensionGames(votes, key);
    const ratings = fitBT(games, runIndex);
    const contested = new Map<string, number>();
    for (const game of games) {
      if (game.winner !== "a" && game.winner !== "b") continue;
      for (const id of [game.run_a, game.run_b]) {
        const contestant = runIndex.get(id);
        if (contestant) contested.set(contestant, (contested.get(contestant) ?? 0) + 1);
      }
    }
    const rows: DimStandingRow[] = [];
    for (const [contestant, rating] of ratings) {
      if (rating !== null) {
        rows.push({ contestant, rating, provisional: (contested.get(contestant) ?? 0) < VOTE_FLOOR });
      }
    }
    rows.sort((a, b) => Number(a.provisional) - Number(b.provisional) || b.rating - a.rating);
    return { key, label, rows };
  });
}
