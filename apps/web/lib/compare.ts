/** Pure helpers for the /compare page (no fs / no server-only, so client-testable). */
import { normalizeSlug } from "./contestantLabel";

/** Validate a run-id param against the known set; unknown/empty → null (picker). */
export function resolveRunId(id: string | undefined, known: Set<string>): string | null {
  return id && known.has(id) ? id : null;
}

/**
 * Parse the comma-separated `who` param into canonical, de-duplicated contestant
 * slugs. Each entry is normalized so a legacy `glm-5.2/raw` and a new `glm-5.2`
 * collapse to the same contestant; blanks and repeats are dropped.
 */
export function parseWho(who: string | undefined): string[] {
  if (!who) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of who.split(",")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const slug = normalizeSlug(trimmed);
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/**
 * Pick a contestant to auto-fill the empty second compare slot: any candidate
 * that isn't `first`. Returns null when there is no distinct candidate (so the
 * caller leaves the slot open). `rand` is injectable for deterministic tests.
 */
export function pickRandomSecond(
  first: string,
  candidates: string[],
  rand: () => number = Math.random,
): string | null {
  const pool = candidates.filter((slug) => slug !== first);
  if (pool.length === 0) return null;
  const i = Math.min(pool.length - 1, Math.max(0, Math.floor(rand() * pool.length)));
  return pool[i];
}

/**
 * For each contestant, the best scene to deep-link a compare to: a task they ran
 * that has the most OTHER contestants (so a real side-by-side is possible), ties
 * broken by task id ascending. A contestant whose only tasks are solo still maps
 * to one of those tasks, so a per-contestant compare link is never dead. Input is
 * any list of `{ task, contestant }` (e.g. run summaries).
 */
export function bestCompareTaskByContestant(
  runs: { task: string; contestant: string }[],
): Map<string, string> {
  const contestantsByTask = new Map<string, Set<string>>();
  const tasksByContestant = new Map<string, Set<string>>();
  for (const { task, contestant } of runs) {
    let ct = contestantsByTask.get(task);
    if (!ct) contestantsByTask.set(task, (ct = new Set()));
    ct.add(contestant);
    let tc = tasksByContestant.get(contestant);
    if (!tc) tasksByContestant.set(contestant, (tc = new Set()));
    tc.add(task);
  }

  const best = new Map<string, string>();
  for (const [contestant, tasks] of tasksByContestant) {
    let bestTask: string | null = null;
    let bestOthers = -1;
    for (const task of [...tasks].sort()) {
      const others = (contestantsByTask.get(task)?.size ?? 1) - 1;
      if (others > bestOthers) {
        bestOthers = others;
        bestTask = task;
      }
    }
    if (bestTask) best.set(contestant, bestTask);
  }
  return best;
}

/**
 * Shuffle the whole comparison: pick a random scene that has at least two
 * contestants, then two distinct contestants that ran it. `pool` is the set of
 * `{ task, contestants }` candidates; scenes with fewer than two contestants are
 * skipped. Returns null when no scene can seat a pair. `rand` is injectable for
 * deterministic tests.
 */
export function pickRandomComparison(
  pool: { task: string; contestants: string[] }[],
  rand: () => number = Math.random,
): { task: string; who: [string, string] } | null {
  const eligible = pool.filter((p) => p.contestants.length >= 2);
  if (eligible.length === 0) return null;
  const scene = eligible[Math.min(eligible.length - 1, Math.floor(rand() * eligible.length))];
  const first = scene.contestants[Math.min(scene.contestants.length - 1, Math.floor(rand() * scene.contestants.length))];
  const second = pickRandomSecond(first, scene.contestants, rand);
  if (!second) return null;
  return { task: scene.task, who: [first, second] };
}

/**
 * The scene id one step from `current` in `taskIds`, wrapping at both ends so the
 * sandbox PREV/NEXT steppers can hop through scenes endlessly without a dead-end
 * button. `dir` is -1 (prev) or +1 (next). Empty list → null; a null or unknown
 * `current` steps from the edge (NEXT → first, PREV → last).
 */
export function stepTask(taskIds: string[], current: string | null, dir: -1 | 1): string | null {
  if (taskIds.length === 0) return null;
  const i = current ? taskIds.indexOf(current) : -1;
  if (i === -1) return dir === 1 ? taskIds[0] : taskIds[taskIds.length - 1];
  const n = taskIds.length;
  return taskIds[(i + dir + n) % n];
}

/**
 * True when every model in `who` ran `sceneContestants` — i.e. the current matchup
 * is fully available on that scene, so switching to it keeps the whole comparison.
 * Empty `who` (nothing selected) → false, so nothing gets marked. Drives the
 * "matchup available here" marker in the sandbox scene dropdown.
 */
export function matchupAvailable(sceneContestants: string[] | undefined, who: string[]): boolean {
  if (who.length === 0 || !sceneContestants) return false;
  const set = new Set(sceneContestants);
  return who.every((slug) => set.has(slug));
}

/**
 * Serialize a (task, contestants) selection to the canonical /sandbox URL. The
 * `who` list keeps its order and uses literal commas as separators (each slug is
 * percent-encoded, so a `/` inside a slug survives). No task → the bare picker.
 * (The legacy /compare route permanently redirects here, preserving params.)
 */
export function compareHref(task: string | null, who: string[], view?: string | null): string {
  if (!task) return "/sandbox";
  let url = `/sandbox?task=${encodeURIComponent(task)}`;
  const encoded = who.filter(Boolean).map(encodeURIComponent).join(",");
  if (encoded) url += `&who=${encoded}`;
  // An explicit view mode survives scene switches and RANDOMIZE.
  if (view) url += `&view=${encodeURIComponent(view)}`;
  return url;
}
