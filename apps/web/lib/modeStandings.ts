import "server-only";
import { fitBT } from "./bradleyTerry";
import {
  contestantModeKey,
  parseContestantModeKey,
  RUN_MODES,
  type RunMode,
} from "./modes";
import type { RunSummary } from "./runsData";
import { buildStandings, type StandingRow } from "./standings";
import type { VoteRecord } from "./votesData";

/** Run id to mode index used to scope a vote without re-reading artifacts. */
export function runModeIndex(runs: RunSummary[]): Map<string, RunMode> {
  return new Map(runs.map((run) => [run.id, run.mode]));
}

/** Votes whose two participants both belong to the selected mode. */
export function sameModeVotes(
  votes: VoteRecord[],
  runModes: Map<string, RunMode>,
  mode: RunMode,
): VoteRecord[] {
  return votes.filter(
    (vote) => runModes.get(vote.run_a) === mode && runModes.get(vote.run_b) === mode,
  );
}

export type ModeStandings = {
  mode: RunMode;
  rows: StandingRow[];
  decisiveVotes: number;
};

/** Independent contestant ladder for each mode, using only within-mode games. */
export function buildModeStandings(
  runs: RunSummary[],
  overallVotes: VoteRecord[],
): ModeStandings[] {
  const runModes = runModeIndex(runs);
  return RUN_MODES.map((mode) => {
    const modeRuns = runs.filter((run) => run.mode === mode);
    const modeVotes = sameModeVotes(overallVotes, runModes, mode);
    const { rows, decisiveVotes } = buildStandings(modeRuns, modeVotes);
    return { mode, rows, decisiveVotes };
  });
}

export type MixedRow = {
  contestant: string;
  mode: RunMode;
  rating: number | null;
  runs: number;
};

/**
 * Connected ladder over contestant-and-mode identities. Both within-mode and
 * cross-mode votes contribute, including a contestant facing itself in another
 * mode; same contestant plus same mode remains a self-game and is ignored.
 */
export function buildMixedStandings(
  runs: RunSummary[],
  overallVotes: VoteRecord[],
): MixedRow[] {
  const runIndex = new Map(
    runs.map((run) => [run.id, contestantModeKey(run.contestant, run.mode)]),
  );
  const ratings = fitBT(overallVotes, runIndex);

  const runsByKey = new Map<string, number>();
  for (const run of runs) {
    const key = contestantModeKey(run.contestant, run.mode);
    runsByKey.set(key, (runsByKey.get(key) ?? 0) + 1);
  }

  const rows = Array.from(runsByKey, ([key, count]) => {
    const { contestant, mode } = parseContestantModeKey(key);
    return { contestant, mode, rating: ratings.get(key) ?? null, runs: count };
  });
  rows.sort(
    (a, b) =>
      a.contestant.localeCompare(b.contestant) ||
      RUN_MODES.indexOf(a.mode) - RUN_MODES.indexOf(b.mode),
  );
  return rows;
}
