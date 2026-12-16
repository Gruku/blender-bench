// User intent: the leaderboard's scope bar offers an Animation board (votes on every animated task: native animated tasks and
// the animated versions of scenes) next to All and each task; the overall board keeps counting animated versions like any task.
import type { RunSummary } from "./runsData";
import { isVariantRun } from "./variantRuns";

export type BoardScope = { kind: "all" } | { kind: "animation" } | { kind: "task"; task: string };

/** The scope a leaderboard URL asks for: a known task wins over `scope=animation`; anything unknown is "all". */
export function parseBoardScope(query: { task?: string; scope?: string }, knownTasks: ReadonlySet<string>): BoardScope {
  if (query.task && knownTasks.has(query.task)) return { kind: "task", task: query.task };
  if (query.scope === "animation") return { kind: "animation" };
  return { kind: "all" };
}

/** A run counts on the Animation board when its task is animated (natively or as a variant). */
export function isAnimationRun(run: Pick<RunSummary, "task" | "variant">, animatedTasks: ReadonlySet<string>): boolean {
  return animatedTasks.has(run.task) || isVariantRun(run);
}

export function runsInScope<R extends Pick<RunSummary, "task" | "variant">>(runs: readonly R[], scope: BoardScope, animatedTasks: ReadonlySet<string>): R[] {
  if (scope.kind === "task") return runs.filter((r) => r.task === scope.task);
  if (scope.kind === "animation") return runs.filter((r) => isAnimationRun(r, animatedTasks));
  return [...runs];
}

/** Votes whose two runs are both in `runs` (a vote on another scope's runs never reaches this board). */
export function votesInScope<V extends { run_a: string; run_b: string }>(votes: readonly V[], runs: readonly { id: string }[]): V[] {
  const ids = new Set(runs.map((r) => r.id));
  return votes.filter((v) => ids.has(v.run_a) && ids.has(v.run_b));
}

/** The scope bar's Animation button: how many animated tasks have runs, and how many of those are animated versions. */
export function animationScopeCounts(runs: readonly Pick<RunSummary, "task" | "variant">[], animatedTasks: ReadonlySet<string>): { tasks: number; versions: number; runs: number } {
  const animated = runs.filter((r) => isAnimationRun(r, animatedTasks));
  const tasks = new Set(animated.map((r) => r.task));
  const versions = new Set(animated.filter(isVariantRun).map((r) => r.task));
  return { tasks: tasks.size, versions: versions.size, runs: animated.length };
}
