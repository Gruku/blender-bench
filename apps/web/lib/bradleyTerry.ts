import type { VoteRecord } from "./votesData";

/**
 * Bradley–Terry ratings over contestants, fit by MM (minorization–maximization)
 * iteration on pairwise win counts.
 *
 * Rules (locked 2026-07-14; display anchor revised 2026-07-14 / web-launch-015):
 * - Each vote is resolved run → contestant via `runIndex` (built with
 *   parseRunId + slugToContestant upstream).
 * - `tie` contributes 0.5 of a win to each side; `both_bad` is excluded from the
 *   fit entirely; votes between two runs of the same contestant are ignored.
 * - Regularization: every *contested* pair (≥1 real game) gets PRIOR virtual
 *   wins added in each direction — a symmetric Beta(PRIOR, PRIOR) prior on each
 *   pairwise win probability (additive smoothing toward a coin-flip). See the
 *   note at PRIOR below.
 * - Converge at max strength-delta < 1e-6 or 500 iterations.
 * - Strengths are normalized to geometric mean 1 over the *ranked* (active)
 *   contestants, so their mean rating is exactly the 1500 anchor.
 *   rating = round(1500 + 400·log10(strength)). This is an Arena-style Elo scale:
 *   the mean of rated models sits at 1500 and 400 points = one decade of odds.
 *   (In natural-log strength θ = ln(p): rating = 1500 + K·(θ − mean θ) with
 *   K = 400/ln10 ≈ 173.72 points per nat.)
 * - A contestant with zero decisive/tie games gets rating null (shown as "—");
 *   the prior touches only contested pairs, so unrated models are never pulled
 *   toward the anchor.
 */

const MAX_ITERS = 500;
const TOLERANCE = 1e-6;
const CLAMP_LO = 1e-12;
const CLAMP_HI = 1e12;

/** Display anchor: mean rating of the ranked contestants. */
const ANCHOR = 1500;

/**
 * Virtual wins added per direction to each contested pair (see the module note).
 *
 * Rationale: an unregularized BT fit on sparse, one-sided data blows up — a 5:0
 * sweep implies an infinite strength ratio, which on the display scale produced
 * absurd spreads (e.g. 3880 vs a negative rating on 5 votes). Adding PRIOR = 0.5
 * "virtual" wins in each direction on every contested pair is a symmetric
 * Beta(0.5, 0.5) prior: it pulls each pair's implied win-rate toward 50%, which
 * caps how far a handful of votes can separate two models, yet its influence
 * fades as real games accumulate (relative weight PRIOR/(PRIOR + games_ij) → 0).
 * With PRIOR = 0.5 a 5:0 pair reads as 5.5:0.5 (≈ ±208 display points off the
 * anchor) instead of ∞, and no realistic dataset can drive a rating negative.
 */
const PRIOR = 0.5;

export type BTRatings = Map<string, number | null>;

export function fitBT(votes: VoteRecord[], runIndex: Map<string, string>): BTRatings {
  const contestants = Array.from(new Set(runIndex.values()));
  const idx = new Map(contestants.map((c, i) => [c, i]));
  const n = contestants.length;

  // wins[i][j] = wins of i over j (ties add 0.5 to each direction).
  const wins: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (const v of votes) {
    if (v.winner === "both_bad") continue;
    const a = runIndex.get(v.run_a);
    const b = runIndex.get(v.run_b);
    if (a === undefined || b === undefined || a === b) continue;
    const i = idx.get(a)!;
    const j = idx.get(b)!;
    if (v.winner === "a") wins[i][j] += 1;
    else if (v.winner === "b") wins[j][i] += 1;
    else if (v.winner === "tie") {
      wins[i][j] += 0.5;
      wins[j][i] += 0.5;
    }
  }

  // Regularize: add PRIOR virtual wins in each direction to every contested
  // pair (snapshot the contested set first so the mutation can't touch a pair
  // that had no real games). See the PRIOR note above.
  const contested: boolean[][] = Array.from({ length: n }, () => new Array(n).fill(false));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i !== j && wins[i][j] + wins[j][i] > 0) contested[i][j] = true;
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (contested[i][j]) wins[i][j] += PRIOR;
    }
  }

  // Total wins per contestant and total games between each pair.
  const totalWins = new Array(n).fill(0);
  const games: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      totalWins[i] += wins[i][j];
      games[i][j] = wins[i][j] + wins[j][i];
    }
  }

  const active: number[] = [];
  for (let i = 0; i < n; i++) {
    let g = 0;
    for (let j = 0; j < n; j++) g += games[i][j];
    if (g > 0) active.push(i);
  }

  const ratings: BTRatings = new Map(contestants.map((c) => [c, null]));
  if (active.length === 0) return ratings;

  // MM iteration on the active sub-graph.
  const p = new Array(n).fill(1);
  for (let iter = 0; iter < MAX_ITERS; iter++) {
    let maxDelta = 0;
    for (const i of active) {
      let denom = 0;
      for (const j of active) {
        if (i === j) continue;
        if (games[i][j] > 0) denom += games[i][j] / (p[i] + p[j]);
      }
      const next = denom > 0 ? totalWins[i] / denom : p[i];
      const clamped = Math.min(CLAMP_HI, Math.max(CLAMP_LO, next));
      maxDelta = Math.max(maxDelta, Math.abs(clamped - p[i]));
      p[i] = clamped;
    }
    if (maxDelta < TOLERANCE) break;
  }

  // Normalize active strengths to geometric mean 1.
  let logSum = 0;
  for (const i of active) logSum += Math.log(p[i]);
  const geoMean = Math.exp(logSum / active.length);
  for (const i of active) {
    const strength = p[i] / geoMean;
    ratings.set(contestants[i], Math.round(ANCHOR + 400 * Math.log10(strength)));
  }
  return ratings;
}
