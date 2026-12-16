import type { VoteRecord } from "./votesData";

/**
 * Tiered / dimension voting (web-launch-017). Pure module — no fs, no
 * "server-only" — so both the client booth (chips + lens banner) and the
 * server (validation, stats, lens hashing) share one source of truth.
 *
 * Two extra signals ride alongside the mandatory one-keypress OVERALL vote:
 *  - CHIPS: optional per-dimension A/=/B verdicts a voter clicks pre-reveal.
 *  - LENS: ~1 pair in 5 the whole one-keypress question is reframed as a single
 *    dimension ("which has better Lighting?"); that vote records as the
 *    dimension instead of "overall". The lens experience is opt-in (default off);
 *    the client ignores the server-computed lens unless the voter enables it.
 * Both stay strictly pre-reveal (blindness) and never dilute the overall ladder.
 */

/**
 * The five judged dimensions. "overall" is the default and lives outside this
 * set. Stored keys (light/comp/model/mtrl/render) are frozen for votes.jsonl
 * back-compat; only the human-facing labels changed.
 */
export type VoteDimension = "light" | "comp" | "model" | "mtrl" | "render" | "adhr";

/** A single chip / lens verdict: A wins, B wins, or a tie. */
export type DimensionVerdict = "a" | "b" | "tie";

export type DimensionMeta = {
  key: VoteDimension;
  /** Full display name shown to users, e.g. "Lighting" — no abbreviations. */
  label: string;
  /** Lens-round question word — the same full display name. */
  lens: string;
};

/** Canonical order for chips, lens rotation, and the leaderboard section. */
export const DIMENSIONS: DimensionMeta[] = [
  { key: "light", label: "Lighting", lens: "Lighting" },
  { key: "comp", label: "Composition", lens: "Composition" },
  { key: "model", label: "Modeling", lens: "Modeling" },
  { key: "mtrl", label: "Materials", lens: "Materials" },
  { key: "render", label: "Render", lens: "Render" },
  { key: "adhr", label: "Adherence", lens: "Adherence" },
];

const DIMENSION_KEYS = new Set<string>(DIMENSIONS.map((d) => d.key));
const VERDICTS = new Set<string>(["a", "b", "tie"]);

/** True for a valid VoteDimension string. */
export function isVoteDimension(x: unknown): x is VoteDimension {
  return typeof x === "string" && DIMENSION_KEYS.has(x);
}

/** True for a valid chip / lens verdict string. */
export function isVerdict(x: unknown): x is DimensionVerdict {
  return typeof x === "string" && VERDICTS.has(x);
}

/**
 * Parse an untrusted `dimensions` chip map, keeping only known dimensions with
 * valid verdicts. Returns undefined if nothing survives (so the field is
 * omitted rather than stored empty). Any non-object input yields undefined.
 */
export function parseDimensions(x: unknown): Partial<Record<VoteDimension, DimensionVerdict>> | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined;
  const out: Partial<Record<VoteDimension, DimensionVerdict>> = {};
  let any = false;
  for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
    if (isVoteDimension(k) && isVerdict(v)) {
      out[k] = v;
      any = true;
    }
  }
  return any ? out : undefined;
}

/** The effective dimension of a vote: its `dimension`, defaulting to "overall". */
export function voteDimension(v: VoteRecord): "overall" | VoteDimension {
  return v.dimension ?? "overall";
}

/**
 * Votes that feed the OVERALL ladder: only true overall votes (missing or
 * "overall" dimension). Lens votes are excluded so the main ladder is never
 * diluted; existing votes (no dimension field) stay counted.
 */
export function overallVotes(votes: VoteRecord[]): VoteRecord[] {
  return votes.filter((v) => voteDimension(v) === "overall");
}

/**
 * Synthetic game list for one dimension's Bradley-Terry fit. Two sources, both
 * decisive/tie games between the same run pair:
 *  - lens votes recorded as this dimension (winner used as-is), and
 *  - chip verdicts for this dimension on any vote (winner := the chip verdict).
 * In practice these are disjoint (chips hide during lens rounds), but combining
 * both is safe: fitBT treats each element as one game.
 */
export function dimensionGames(votes: VoteRecord[], dim: VoteDimension): VoteRecord[] {
  const out: VoteRecord[] = [];
  for (const v of votes) {
    if (v.dimension === dim) out.push(v);
    const chip = v.dimensions?.[dim];
    if (chip) out.push({ ...v, winner: chip, dimension: dim, dimensions: undefined });
  }
  return out;
}

/** Deterministic FNV-1a hash of a string → uint32. */
function hashStr(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Decide whether a pair is a LENS round and which dimension, from a stable hash
 * of its two opaque render tokens. Deterministic and server-computed so the
 * value can be passed as a prop — a client-side Math.random here would cause a
 * hydration mismatch. ~1 in 5 pairs (hash mod 5) get a lens; the lens rotates
 * across the five dimensions decorrelated from the mod-5 gate.
 */
export function lensForTokens(tokenA: string, tokenB: string): VoteDimension | null {
  const h = hashStr(`${tokenA}|${tokenB}`);
  if (h % 5 !== 0) return null;
  return DIMENSIONS[Math.floor(h / 5) % DIMENSIONS.length].key;
}
