import "server-only";
// User intent: About and Home quote live counts (tasks, splats, animated versions, votes) from the data the site already
// reads, so the copy never carries a number that can go stale or was typed in by hand.
import { listRuns, type RunSummary } from "./runsData";
import { listRatingVotes } from "./ratingVotes";
import { overallVotes } from "./dimensions";
import { listTasks } from "./tasksData";
import { taskStatus, type BenchTask } from "./promptCompose";
import { isAnimatedTask } from "./taskKinds";
import { isVariantRun } from "./variantRuns";

export type SiteFacts = {
  runs: number;
  contestants: number;
  /** Votes that feed the ratings (blind overall votes across comparable prompts). */
  votes: number;
  /** Active authored tasks. */
  tasks: number;
  /** Active tasks judged on an exported GLB (the rest are judged in the scene, as a splat). */
  glbTasks: number;
  /** Active authored tasks that are animations by themselves (not variants). */
  animatedTasks: number;
  /** Animated versions: generated variants that already have at least one run. */
  animatedVersionTasks: number;
  animatedVersionRuns: number;
  /** Runs of scene tasks that have a finished splat on disk. */
  splatRuns: number;
};

/** Pure core of siteFacts: counts over the loaded runs, tasks and rating votes. */
export function computeSiteFacts(runs: readonly RunSummary[], tasks: readonly BenchTask[], votes: number): SiteFacts {
  const active = tasks.filter((t) => !t.variant && taskStatus(t) === "active");
  const variantRuns = runs.filter(isVariantRun);
  return {
    runs: runs.length,
    contestants: new Set(runs.map((r) => r.contestant)).size,
    votes,
    tasks: active.length,
    glbTasks: active.filter((t) => t.declaredDeliverable === "glb").length,
    animatedTasks: active.filter((t) => isAnimatedTask(t)).length,
    animatedVersionTasks: new Set(variantRuns.map((r) => r.task)).size,
    animatedVersionRuns: variantRuns.length,
    splatRuns: runs.filter((r) => r.hasSplat).length,
  };
}

export function siteFacts(): SiteFacts {
  const runs = listRuns();
  return computeSiteFacts(runs, listTasks(), overallVotes(listRatingVotes(runs)).length);
}
