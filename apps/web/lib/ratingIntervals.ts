// User intent: the leaderboard shows how sure each rating is (a 90% interval and an exact +/- reading), not a bare number,
// so a few votes never read as a settled ranking. Reuses fitBT as is: the interval is a seeded bootstrap over the votes.
import { fitBT } from "./bradleyTerry";
import type { VoteRecord } from "./votesData";

export type RatingInterval = { lo: number; hi: number };

type IntervalOptions = { resamples?: number; seed?: number; level?: number };

const DEFAULT_RESAMPLES = 120;
/** Below this many usable votes a bootstrap says nothing; callers show "no interval yet". */
export const MIN_VOTES_FOR_INTERVAL = 3;

/** Small seeded PRNG (mulberry32) so the same votes always give the same interval. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base] + (sorted[Math.min(base + 1, sorted.length - 1)] - sorted[base]) * rest;
}

/**
 * Percentile-bootstrap interval of each contestant's Bradley-Terry rating (same fit, same anchor as the board).
 * Votes are resampled with replacement; a contestant that falls out of a resample (no games) is skipped for that draw and
 * needs at least half the draws to get an interval. Both_bad votes and self-games never reach the fit, so they are not drawn.
 * The interval is widened to contain `point` when given, so the plotted dot never sits outside its own whisker.
 */
export function bootstrapIntervals(
  votes: readonly VoteRecord[],
  runIndex: Map<string, string>,
  point: ReadonlyMap<string, number | null> = new Map(),
  opts: IntervalOptions = {},
): Map<string, RatingInterval> {
  const resamples = opts.resamples ?? DEFAULT_RESAMPLES;
  const level = opts.level ?? 0.9;
  const usable = votes.filter((v) => {
    if (v.winner === "both_bad") return false;
    const a = runIndex.get(v.run_a);
    const b = runIndex.get(v.run_b);
    return a !== undefined && b !== undefined && a !== b;
  });
  const out = new Map<string, RatingInterval>();
  if (usable.length < MIN_VOTES_FOR_INTERVAL) return out;

  const next = rng(opts.seed ?? 20261201);
  const samples = new Map<string, number[]>();
  for (let i = 0; i < resamples; i++) {
    const draw: VoteRecord[] = [];
    for (let k = 0; k < usable.length; k++) draw.push(usable[Math.floor(next() * usable.length)]);
    for (const [contestant, rating] of fitBT(draw, runIndex)) {
      if (rating === null) continue;
      const list = samples.get(contestant);
      if (list) list.push(rating);
      else samples.set(contestant, [rating]);
    }
  }
  const tail = (1 - level) / 2;
  for (const [contestant, list] of samples) {
    if (list.length < resamples / 2) continue;
    list.sort((x, y) => x - y);
    let lo = quantile(list, tail);
    let hi = quantile(list, 1 - tail);
    const p = point.get(contestant);
    if (typeof p === "number") {
      lo = Math.min(lo, p);
      hi = Math.max(hi, p);
    }
    out.set(contestant, { lo: Math.round(lo), hi: Math.round(hi) });
  }
  return out;
}

const memo = new Map<string, Map<string, RatingInterval>>();

/** bootstrapIntervals, remembered per (votes, contestants): the leaderboard is rendered on every request and the draw is the costly part. */
export function bootstrapIntervalsCached(
  votes: readonly VoteRecord[],
  runIndex: Map<string, string>,
  point: ReadonlyMap<string, number | null> = new Map(),
  opts: IntervalOptions = {},
): Map<string, RatingInterval> {
  let h = 2166136261;
  const mix = (s: string) => {
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  };
  for (const v of votes) mix(v.run_a + "|" + v.run_b + "|" + v.winner);
  for (const c of new Set(runIndex.values())) mix(c);
  const key = `${votes.length}:${runIndex.size}:${h >>> 0}:${opts.resamples ?? ""}:${opts.seed ?? ""}:${opts.level ?? ""}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const fresh = bootstrapIntervals(votes, runIndex, point, opts);
  if (memo.size >= 24) memo.delete(memo.keys().next().value!);
  memo.set(key, fresh);
  return fresh;
}

/** Half the interval width as one exact number for the table ("+/- 41"); the interval is not always symmetric. */
export const halfWidth = (i: RatingInterval): number => Math.round((i.hi - i.lo) / 2);

/** Shared horizontal domain for every row's whisker so intervals can be compared by eye: padded min/max of all ends. */
export function intervalDomain(rows: readonly { rating: number | null; interval?: RatingInterval | null }[]): [number, number] {
  const ends: number[] = [];
  for (const r of rows) {
    if (r.rating === null) continue;
    ends.push(r.rating);
    if (r.interval) ends.push(r.interval.lo, r.interval.hi);
  }
  if (ends.length === 0) return [1400, 1600];
  const lo = Math.min(...ends);
  const hi = Math.max(...ends);
  const pad = Math.max((hi - lo) * 0.06, 10);
  return [Math.floor((lo - pad) / 10) * 10, Math.ceil((hi + pad) / 10) * 10];
}

/** Position of `v` in the domain as a percentage, clamped to the track. */
export function domainPct(v: number, [lo, hi]: [number, number]): number {
  return Math.min(100, Math.max(0, ((v - lo) / (hi - lo || 1)) * 100));
}
