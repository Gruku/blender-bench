// User intent: the home page shows one real splat scene and one real animated version, so a first-time visitor sees what the
// bench produces before voting. One place picks them, so the choice is the same everywhere and stays testable.
import type { RunSummary } from "./runsData";
import { isVariantRun } from "./variantRuns";

type Example = Pick<
  RunSummary,
  "id" | "task" | "status" | "stamp" | "renderFiles" | "hasSplat" | "splatAuto" | "heroBlank" | "doneDeclared" | "sceneObjects" | "video" | "noMotion" | "variant"
>;

/** Runs the operator wants on the home page, in order of preference (a run id that is not eligible is skipped). None eligible = newest eligible. */
export const FEATURED_RUN_IDS: readonly string[] = [];

const newestFirst = <T extends { stamp: string }>(a: T, b: T) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0);

/** Finished, non-blank scene run with a ready splat: a run that declared done and has objects wins, newest first. */
export function pickSplatExample<T extends Example>(runs: readonly T[], featured: readonly string[] = FEATURED_RUN_IDS): T | null {
  const pool = runs.filter(
    (r) => r.status === "ok" && r.hasSplat && r.splatAuto === true && r.renderFiles.length > 0 && !r.heroBlank && !isVariantRun(r) && !r.video,
  );
  const score = (r: T) => (r.doneDeclared ? 2 : 0) + ((r.sceneObjects ?? 0) > 0 ? 1 : 0);
  const pinned = featured.map((id) => pool.find((r) => r.id === id)).find(Boolean);
  return pinned ?? [...pool].sort((a, b) => score(b) - score(a) || newestFirst(a, b))[0] ?? null;
}

/** An animation that moves more than the camera: an animated version of a scene first, else a native animated task. */
export function pickAnimatedExample<T extends Example>(runs: readonly T[], animatedTasks: ReadonlySet<string>): T | null {
  const pool = runs.filter((r) => r.status === "ok" && !!r.video && r.noMotion !== true && (isVariantRun(r) || animatedTasks.has(r.task)));
  return [...pool].sort((a, b) => Number(isVariantRun(b)) - Number(isVariantRun(a)) || newestFirst(a, b))[0] ?? null;
}
