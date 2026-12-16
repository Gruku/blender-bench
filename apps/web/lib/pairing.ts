import type { RunSummary } from "./runsData";
import type { VoteRecord } from "./votesData";
import type { RunMode } from "./modes";
import { threeDMedium } from "./autoView";
import { pairable, type BreakingTable } from "./promptCompat";

/**
 * Blind-vote pair selection. Pure function (no fs) so it is fully testable.
 *
 * Candidates: same task, different contestants, both runs have at least one
 * render file, both runs completed (status "ok"). Salvaged runs — a model that
 * died mid-build, whose partial scene is still captured for inspection — carry
 * a non-ok status and must never be rated: their scene is truncated by the
 * failure, not by the model's ability. Blank captures — status "ok" but the
 * hero render is a flat frame or the scene has zero objects (typically a script
 * exception after setup) — are also excluded: a voter shown one reads it as the
 * site failing to load, and the pane carries no signal to judge. Those runs
 * stay visible in /runs as failures; they just aren't dealt into the blind
 * booth. So are animated-version runs proven to have no motion (`noMotion === true`).
 * An animated version (`<base>~animate`) is its own pool: runs pair by task id, so it never meets its base task, and
 * its prompt epochs are those of the variant's own version, not its source runs' base version. A scene task's run additionally needs a finished ok splat (`needsSplat`). Coverage-first: prefer pairs whose two
 * runs have the fewest total votes so far, random among the least-voted. Side
 * order is randomized.
 *
 * `rng()` is consumed twice, in order: (1) choose among least-voted candidates,
 * (2) decide the side swap.
 */

export type VotePair = {
  task: string;
  a: RunSummary;
  b: RunSummary;
  isSideSwap: boolean;
  isRepeat: boolean;
};

function pairKey(x: string, y: string): string {
  return x < y ? `${x}|${y}` : `${y}|${x}`;
}

/** Both runs show the same 3D medium in the booth (lib/autoView threeDMedium): a splat on both sides (a leftover GLB is ignored there), or the same GLB-or-2D fallback. */
function sameThreeDView(x: RunSummary, y: RunSummary): boolean {
  const medium = (r: RunSummary) => threeDMedium({ splatReady: r.splatAuto === true, hasGlb: r.hasGlb });
  return medium(x) === medium(y);
}

export function pickPair(
  runs: RunSummary[],
  votes: VoteRecord[],
  rng: () => number,
  taskFilter?: string,
  opts?: {
    mode?: RunMode;
    crossMode?: boolean;
    excludeTasks?: ReadonlySet<string>;
    breaking?: BreakingTable;
    /** Runs dealt only with a finished, ok splat (lib/voteSplatGate runNeedsSplat: scene tasks, per the gate mode). */
    needsSplat?: (run: RunSummary) => boolean;
    /**
     * Runs dealt only with their authored animation video (lib/autoView votingNeedsVideo: video tasks). Both sides of a
     * video task's pair then always have the video, so AUTO opens it on both.
     */
    needsVideo?: (run: RunSummary) => boolean;
    /**
     * True for a run of a scene task (taskOutputs(deliverable).splat && !glb). Two such runs are dealt together only
     * when they offer the same 3D view, so a blind pair never shows a splat on one side and a GLB on the other
     * (different lighting = a systematic bias): both have a done+ok splat, or neither has one and both share the
     * same GLB-or-2D fallback. A run with no same-view partner simply isn't dealt (until its splat lands).
     */
    sceneTask?: (run: RunSummary) => boolean;
  },
): VotePair | null {
  const voteCount = new Map<string, number>();
  const votedPairs = new Set<string>();
  for (const v of votes) {
    voteCount.set(v.run_a, (voteCount.get(v.run_a) ?? 0) + 1);
    voteCount.set(v.run_b, (voteCount.get(v.run_b) ?? 0) + 1);
    votedPairs.add(pairKey(v.run_a, v.run_b));
  }

  const eligible = runs.filter(
    (r) =>
      r.renderFiles.length > 0 &&
      r.status === "ok" &&
      // Blank capture: nothing for a voter to judge (see the doc comment above).
      // `sceneObjects === null` (legacy metrics) stays eligible; only a recorded
      // empty scene disqualifies.
      !r.heroBlank &&
      r.sceneObjects !== 0 &&
      // An animation in which nothing but a camera moved is not an animation (capture.no_motion, proven by the
      // motion probe). Only a recorded true excludes: null/absent is "unknown" and stays in.
      r.noMotion !== true &&
      // Archived runs (superseded prompt versions) are retired from voting.
      // Callers already pass the active pool, but filter defensively so an
      // archived run can never be offered even if one slips into `runs`.
      !r.archived &&
      // Archived / calibration tasks are not dealt into new pairings; votes
      // already cast on them still count (they live in the vote log).
      !opts?.excludeTasks?.has(r.task) &&
      // Scene tasks are judged in the splat: a run enters the pool only once its splat is done with quality ok.
      // A glb task is judged on its GLB, so it is never gated on its splat.
      (!opts?.needsSplat?.(r) || r.splatAuto === true) &&
      (!opts?.needsVideo?.(r) || !!r.video) &&
      (!taskFilter || r.task === taskFilter) &&
      (!opts?.mode || r.mode === opts.mode),
  );
  const crossMode = opts?.crossMode === true;
  const candidates: { lo: RunSummary; hi: RunSummary; weight: number }[] = [];
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const x = eligible[i];
      const y = eligible[j];
      if (x.task !== y.task) continue;
      if (opts?.sceneTask?.(x) && opts.sceneTask(y) && !sameThreeDView(x, y)) continue;
      // Never deal a pair across a breaking prompt change (lib/promptCompat); no fallback.
      if (!pairable(opts?.breaking?.[x.task] ?? [], x.promptVersionRecorded, y.promptVersionRecorded)) continue;
      if (crossMode) {
        if (x.mode === y.mode) continue;
      } else if (x.mode !== y.mode || x.contestant === y.contestant) {
        continue;
      }
      // Canonical order by id keeps the pair key / repeat check stable.
      const [lo, hi] = x.id < y.id ? [x, y] : [y, x];
      const weight = (voteCount.get(lo.id) ?? 0) + (voteCount.get(hi.id) ?? 0);
      candidates.push({ lo, hi, weight });
    }
  }
  if (candidates.length === 0) return null;

  const minWeight = Math.min(...candidates.map((c) => c.weight));
  const leastVoted = candidates.filter((c) => c.weight === minWeight);
  const chosen = leastVoted[Math.floor(rng() * leastVoted.length) % leastVoted.length];

  const isSideSwap = rng() < 0.5;
  const a = isSideSwap ? chosen.hi : chosen.lo;
  const b = isSideSwap ? chosen.lo : chosen.hi;

  return {
    task: chosen.lo.task,
    a,
    b,
    isSideSwap,
    isRepeat: votedPairs.has(pairKey(chosen.lo.id, chosen.hi.id)),
  };
}
