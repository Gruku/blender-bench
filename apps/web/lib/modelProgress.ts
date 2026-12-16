// User intent: show how models progress: when each contestant entered the bench (x axis of the model chart) and how the
// same contestant ranks on built scenes versus on animating its own scene (the Animation board).
import type { RunSummary } from "./runsData";

const MS_PER_DAY = 86_400_000;

/** Epoch day of a run's start: the run id stamp (YYYYMMDD-HHMMSS), else the recorded start time; null if neither parses. */
export function runDay(run: Pick<RunSummary, "stamp" | "startedAt">): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(run.stamp ?? "");
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : run.startedAt ? Date.parse(run.startedAt) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / MS_PER_DAY) : null;
}

/** The day each contestant first ran on the bench: the closest thing the data has to "when this model arrived". */
export function firstRunDays(runs: readonly Pick<RunSummary, "contestant" | "stamp" | "startedAt">[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const run of runs) {
    const day = runDay(run);
    if (day === null) continue;
    const prev = out.get(run.contestant);
    if (prev === undefined || day < prev) out.set(run.contestant, day);
  }
  return out;
}

export const formatDay = (day: number): string => new Date(day * MS_PER_DAY).toISOString().slice(0, 10);

type BoardRow = { contestant: string; rating: number | null; provisional?: boolean };

export type RankShift = {
  contestant: string;
  sceneRank: number;
  animationRank: number;
  sceneRating: number;
  animationRating: number;
  /** Positive = ranks higher animating than building; ranks are among the contestants rated on both boards. */
  shift: number;
  provisional: boolean;
};

/**
 * Compare each contestant's place on the scene board with its place on the animation board. Two separate Bradley-Terry fits
 * are each anchored to 1500, so only the ranks among contestants rated on both are comparable, not the raw ratings.
 */
export function rankShifts(scene: readonly BoardRow[], animation: readonly BoardRow[]): RankShift[] {
  const anim = new Map(animation.filter((r) => r.rating !== null).map((r) => [r.contestant, r]));
  const both = scene.filter((r) => r.rating !== null && anim.has(r.contestant));
  const rank = (rows: { contestant: string; rating: number }[]) => {
    const sorted = [...rows].sort((a, b) => b.rating - a.rating);
    return new Map(rows.map((r) => [r.contestant, sorted.filter((o) => o.rating > r.rating).length + 1]));
  };
  const sceneRanks = rank(both.map((r) => ({ contestant: r.contestant, rating: r.rating! })));
  const animRanks = rank(both.map((r) => ({ contestant: r.contestant, rating: anim.get(r.contestant)!.rating! })));
  return both
    .map((r) => {
      const a = anim.get(r.contestant)!;
      const sceneRank = sceneRanks.get(r.contestant)!;
      const animationRank = animRanks.get(r.contestant)!;
      return {
        contestant: r.contestant,
        sceneRank,
        animationRank,
        sceneRating: r.rating!,
        animationRating: a.rating!,
        shift: sceneRank - animationRank,
        provisional: !!r.provisional || !!a.provisional,
      };
    })
    .sort((x, y) => x.sceneRank - y.sceneRank || x.contestant.localeCompare(y.contestant));
}
