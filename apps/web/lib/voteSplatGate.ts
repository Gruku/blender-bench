// User intent: the vote pool requires a finished ok splat for scene-task runs (splat-first ruling), but the user decides when
// that bites. This is the ONE switch: "all" gates every scene run, "new" only runs started on/after the cutoff (old runs
// stay votable until their splats are backfilled), "off" disables the gate. glb tasks are never gated (judged on their GLB),
// nor are video tasks (capture: video and animate variants: judged on their video, ruled 2026-12-02).
import { taskOutputs, type Deliverable } from "./autoView";

export type SplatGateMode = "all" | "new" | "off";

/** Default "new" until the user chooses (2026-11-30): shipping must not shrink the pool before the backfill. */
export const SPLAT_GATE_MODE: SplatGateMode = "new";
/** "new" gates runs started at or after this instant: the day the gate ships. */
export const SPLAT_GATE_CUTOFF = "2026-11-30T00:00:00Z";

/** The vote-pool rule in words, derived from the one switch above so public copy cannot drift from it. */
export function splatGateSentence(mode: SplatGateMode = SPLAT_GATE_MODE, cutoff: string = SPLAT_GATE_CUTOFF): string {
  if (mode === "off") return "A scene run does not need a finished splat to enter the vote pool.";
  const base = "A scene run (an animation is judged on its video and is exempt) enters the vote pool only once its splat has finished with good quality";
  if (mode === "all") return `${base}.`;
  const day = new Date(cutoff).toISOString().slice(0, 10);
  return `${base} (this applies to runs started on or after ${day}; earlier runs still vote on their renders).`;
}

/** Whether this run must have a done+ok splat to be dealt into a vote. A run with no recorded start counts as old. */
export function runNeedsSplat(
  run: { startedAt: string | null },
  deliverable: Deliverable,
  mode: SplatGateMode = SPLAT_GATE_MODE,
  cutoff: string = SPLAT_GATE_CUTOFF,
  capturesVideo = false,
): boolean {
  if (mode === "off" || !taskOutputs(deliverable, capturesVideo).gatesVoteOnSplat) return false;
  if (mode === "all") return true;
  const started = run.startedAt ? Date.parse(run.startedAt) : NaN;
  return Number.isFinite(started) && started >= Date.parse(cutoff);
}
