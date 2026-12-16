import type { StandingRow } from "./standings";
import { contestantLabel } from "./contestantLabel";

/**
 * Model-comparison data + the pure scale/normalization math behind the
 * leaderboard scatter charts and the visual-ELO bar. Kept free of `server-only`
 * so the scale helpers are unit-testable and the client chart can reuse the
 * types. `buildModelPoints` runs on the server (it consumes standings rows) but
 * touches no filesystem — every function here is pure over its inputs.
 */

/** One model as a scatter point: aggregate metrics across its runs + BT rating. */
export type ModelPoint = {
  slug: string;
  label: string;
  /** BT rating, or null when the model has no decisive/tie votes yet. */
  rating: number | null;
  avgCost: number | null;
  avgDurationS: number | null;
  avgCalls: number | null;
  runs: number;
  votes: number;
  /** Epoch day of the contestant's first run (when it arrived on the bench); null when no run carries a date. */
  firstRunDay: number | null;
  /** 90% bootstrap interval of the rating, when there are enough votes to draw one. */
  interval: { lo: number; hi: number } | null;
};

/** Map standings rows (which already carry the per-model means + rating) to points. */
export function buildModelPoints(
  rows: StandingRow[],
  extra: { firstRunDays?: ReadonlyMap<string, number>; intervals?: ReadonlyMap<string, { lo: number; hi: number }> } = {},
): ModelPoint[] {
  return rows.map((r) => ({
    slug: r.contestant,
    label: contestantLabel(r.contestant),
    rating: r.rating,
    avgCost: r.avgCost,
    avgDurationS: r.avgDurationS,
    avgCalls: r.avgCalls,
    runs: r.runs,
    votes: r.votes,
    firstRunDay: extra.firstRunDays?.get(r.contestant) ?? null,
    interval: extra.intervals?.get(r.contestant) ?? null,
  }));
}

export type MetricKey = "cost" | "time" | "calls" | "entered";

export type MetricDef = {
  key: MetricKey;
  /** Short button label. */
  label: string;
  /** Full x-axis caption. */
  axisLabel: string;
  /** Log-scale the x-axis (cost spread is wide; time/calls stay linear). */
  log: boolean;
  /** Pull the x value off a point (may be null → point is skipped for this metric). */
  get: (p: ModelPoint) => number | null;
  /** Format a value for ticks + tooltip. */
  format: (v: number) => string;
};

const fmtUsd = (v: number) => `$${v < 1 ? v.toFixed(3) : v.toFixed(2)}`;
const fmtSecs = (v: number) => (v >= 90 ? `${Math.round(v / 60)}m` : `${Math.round(v)}s`);
const fmtInt = (v: number) => String(Math.round(v));
const fmtDay = (v: number) => new Date(Math.round(v) * 86_400_000).toISOString().slice(0, 10);

export const METRICS: MetricDef[] = [
  {
    key: "cost",
    label: "Cost",
    axisLabel: "Mean cost per task (USD, log scale)",
    log: true,
    get: (p) => p.avgCost,
    format: fmtUsd,
  },
  {
    key: "time",
    label: "Time",
    axisLabel: "Mean wall-clock per task",
    log: false,
    get: (p) => p.avgDurationS,
    format: fmtSecs,
  },
  {
    key: "calls",
    label: "Tool calls",
    axisLabel: "Mean tool calls per task",
    log: false,
    get: (p) => p.avgCalls,
    format: fmtInt,
  },
  {
    key: "entered",
    label: "Entered",
    axisLabel: "Day the model first ran on the bench (how models progress over time)",
    log: false,
    get: (p) => p.firstRunDay,
    format: fmtDay,
  },
];

export function metricDef(key: MetricKey): MetricDef {
  return METRICS.find((m) => m.key === key) ?? METRICS[0];
}

/**
 * Linear or log projection from a data domain to a pixel range. For log scales
 * the domain must be strictly positive; callers derive the domain from the data
 * via {@link niceDomain}, which clamps the log floor above zero.
 */
export function makeScale(
  domain: [number, number],
  range: [number, number],
  log = false,
): (v: number) => number {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  if (log) {
    const l0 = Math.log10(Math.max(d0, Number.MIN_VALUE));
    const l1 = Math.log10(Math.max(d1, Number.MIN_VALUE));
    const span = l1 - l0 || 1;
    return (v) => r0 + ((Math.log10(Math.max(v, Number.MIN_VALUE)) - l0) / span) * (r1 - r0);
  }
  const span = d1 - d0 || 1;
  return (v) => r0 + ((v - d0) / span) * (r1 - r0);
}

/**
 * A padded [min, max] domain for a set of values. Linear domains pad by a
 * fraction of the range (and split a degenerate single value); log domains pad
 * multiplicatively and never return a non-positive floor. Empty input → a unit
 * domain so scales stay defined.
 */
export function niceDomain(values: number[], log = false, pad = 0.08): [number, number] {
  const nums = values.filter((v) => Number.isFinite(v) && (!log || v > 0));
  if (nums.length === 0) return log ? [0.001, 1] : [0, 1];
  let lo = Math.min(...nums);
  let hi = Math.max(...nums);
  if (log) {
    if (lo === hi) return [lo / 2, hi * 2];
    const f = Math.pow(hi / lo, pad);
    return [lo / f, hi * f];
  }
  const nonNeg = nums.every((v) => v >= 0);
  if (lo === hi) {
    const d = Math.abs(lo) * pad || 1;
    return [nonNeg && lo - d < 0 ? 0 : lo - d, hi + d];
  }
  const d = (hi - lo) * pad;
  // A count/duration axis shouldn't pad below zero into meaningless negatives.
  return [nonNeg && lo - d < 0 ? 0 : lo - d, hi + d];
}

/** Rating domain for the y-axis: padded, with a sane floor when ratings are tight. */
export function ratingDomain(ratings: number[]): [number, number] {
  if (ratings.length === 0) return [1400, 1600];
  const lo = Math.min(...ratings);
  const hi = Math.max(...ratings);
  if (lo === hi) return [lo - 60, hi + 60];
  const d = Math.max((hi - lo) * 0.15, 20);
  return [lo - d, hi + d];
}

/**
 * Evenly spaced axis ticks across a domain (inclusive of both ends). For log
 * axes the steps are geometric so labels land at readable magnitudes.
 */
export function axisTicks(domain: [number, number], count = 4, log = false): number[] {
  const [d0, d1] = domain;
  const out: number[] = [];
  if (log) {
    const l0 = Math.log10(Math.max(d0, Number.MIN_VALUE));
    const l1 = Math.log10(Math.max(d1, Number.MIN_VALUE));
    for (let i = 0; i <= count; i++) out.push(Math.pow(10, l0 + ((l1 - l0) * i) / count));
  } else {
    for (let i = 0; i <= count; i++) out.push(d0 + ((d1 - d0) * i) / count);
  }
  return out;
}

/**
 * Visual-ELO bar widths (percent 0–100) normalized across the ranked rows shown.
 * The top rating fills the bar; the lowest ranked keeps a `floor` stub so it is
 * never invisible; a lone ranked row fills. Unranked rows (rating null) get 0.
 */
export function ratingBarWidths(
  rows: { contestant: string; rating: number | null }[],
  floor = 12,
): Map<string, number> {
  const ranked = rows.filter((r) => r.rating !== null) as { contestant: string; rating: number }[];
  const out = new Map<string, number>();
  for (const r of rows) out.set(r.contestant, 0);
  if (ranked.length === 0) return out;
  const lo = Math.min(...ranked.map((r) => r.rating));
  const hi = Math.max(...ranked.map((r) => r.rating));
  for (const r of ranked) {
    if (hi === lo) out.set(r.contestant, 100);
    else out.set(r.contestant, floor + ((r.rating - lo) / (hi - lo)) * (100 - floor));
  }
  return out;
}
