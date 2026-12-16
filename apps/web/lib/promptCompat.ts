/**
 * User intent (ruling 2026-11-23): we judge each task-prompt change as BREAKING or
 * COMPATIBLE. A breaking change splits the task's history into compatibility epochs;
 * runs are only comparable (pairable, rated against each other) inside one epoch.
 * Harness, system, category and block changes are never breaking and never consulted here.
 *
 * Pure (no fs, no server-only): pairing, drift, ratings, Task Studio and the
 * comparison pages share it. A task lists its breaking versions in frontmatter as
 * `prompt_breaking: [v2]`; no list means every version pairs.
 */

/** task id -> versions judged breaking relative to the previous version. */
export type BreakingTable = Record<string, string[]>;

const VERSION_RE = /^v([1-9]\d*)$/;

/** Numeric part of a canonical `vN` version; null for anything else. */
export function versionNumber(version: string | null | undefined): number | null {
  const match = version ? VERSION_RE.exec(version) : null;
  return match ? Number(match[1]) : null;
}

/** Keep only valid, unique `vN` entries, ascending, so a hand-edited list cannot break comparisons. */
export function normalizeBreaking(list: readonly string[] | undefined): string[] {
  const nums = new Set<number>();
  for (const item of list ?? []) {
    const n = versionNumber(item.trim());
    if (n !== null) nums.add(n);
  }
  return [...nums].sort((a, b) => a - b).map((n) => `v${n}`);
}

/**
 * Epoch of a version: how many breaking versions are <= it. A run with no (or an
 * unparseable) recorded version is epoch 0 — which, with no breaking list, is every run's epoch.
 */
export function epochOf(breaking: readonly string[], version: string | null | undefined): number {
  const n = versionNumber(version);
  if (n === null) return 0;
  return breaking.filter((b) => (versionNumber(b) ?? Infinity) <= n).length;
}

/** Two runs are pairable (comparable) iff they sit in the same epoch. */
export function pairable(breaking: readonly string[], a: string | null | undefined, b: string | null | undefined): boolean {
  return epochOf(breaking, a) === epochOf(breaking, b);
}

export type Judgement = "same" | "compatible" | "breaking";

/** Equal versions -> same; same epoch -> compatible; else breaking. */
export function judge(breaking: readonly string[], a: string | null | undefined, b: string | null | undefined): Judgement {
  if ((a ?? null) === (b ?? null)) return "same";
  return pairable(breaking, a, b) ? "compatible" : "breaking";
}

/** Bucket items by epoch (ascending). */
export function groupByEpoch<T>(
  items: readonly T[],
  breaking: readonly string[],
  versionOf: (item: T) => string | null | undefined,
): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const item of items) {
    const epoch = epochOf(breaking, versionOf(item));
    const bucket = groups.get(epoch);
    if (bucket) bucket.push(item);
    else groups.set(epoch, [item]);
  }
  return new Map([...groups.entries()].sort((x, y) => x[0] - y[0]));
}

/** The one place that decides which cast votes are comparable and so may feed ratings. */
export type VoteLike = { task: string; run_a: string; run_b: string };

export function splitVotesByCompatibility<V extends VoteLike>(
  votes: readonly V[],
  versionOfRun: ReadonlyMap<string, string | null>,
  table: BreakingTable,
): { compatible: V[]; excluded: V[] } {
  const compatible: V[] = [];
  const excluded: V[] = [];
  for (const vote of votes) {
    const breaking = table[vote.task];
    // Votes on runs we cannot see (or tasks with no judgements) cannot be judged: keep them.
    if (!breaking?.length || !versionOfRun.has(vote.run_a) || !versionOfRun.has(vote.run_b)) {
      compatible.push(vote);
      continue;
    }
    (pairable(breaking, versionOfRun.get(vote.run_a), versionOfRun.get(vote.run_b)) ? compatible : excluded).push(vote);
  }
  return { compatible, excluded };
}
