import "server-only";
// User intent: build the scene picker's entries once for every page — title, category, run counts, the best hero render
// (thumbnail + inline LQIP), status and delivery — from the runs and task files the page already loads.
import path from "node:path";
import type { RunSummary } from "./runsData";
import { runsDir } from "./runsData";
import type { BenchTask } from "./promptCompose";
import { taskStatus } from "./promptCompose";
import { isAnimatedTask } from "./taskKinds";
import { isVariantId } from "./taskVariants";
import { taskDeliverable } from "./autoView";
import { renderUrl } from "./artifacts";
import { repairedAssetUrl } from "./runRepair";
import { peekPosterLqip } from "./imageVariants";
import { pickHeroRun, type SceneEntry } from "./scenePicker";

/** One entry per task that has runs in `runs` (a task id with no task file becomes an "untracked" entry). */
export function buildSceneEntries(runs: RunSummary[], tasks: BenchTask[], opts: { variants?: boolean } = {}): SceneEntry[] {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const byTask = new Map<string, RunSummary[]>();
  for (const r of runs) {
    // Animated versions are videos, not scenes: only a page that can show them (the gallery) asks for them.
    if (!opts.variants && isVariantId(r.task)) continue;
    const list = byTask.get(r.task);
    if (list) list.push(r);
    else byTask.set(r.task, [r]);
  }
  return [...byTask].map(([id, list]) => {
    const task = taskById.get(id);
    const hero = pickHeroRun(list);
    const file = hero?.renderFiles[0];
    const thumb = hero && file ? repairedAssetUrl(renderUrl(hero.id, file), hero.repair) : null;
    return {
      id,
      title: task?.title ?? id,
      category: task?.category ?? "",
      runs: list.length,
      status: task ? taskStatus(task) : "untracked",
      animated: isAnimatedTask(task),
      deliverable: task ? taskDeliverable(task) : "scene",
      thumb,
      lqip: hero && file ? peekPosterLqip(path.join(runsDir(), hero.id, "renders", file)) : null,
      newest: list.reduce((m, r) => (r.stamp > m ? r.stamp : m), ""),
    } satisfies SceneEntry;
  });
}
