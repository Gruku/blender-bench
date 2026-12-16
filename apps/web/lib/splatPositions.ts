// User intent: the user looks at the same places in every splat set, so camera positions are remembered per run and each new
// set of variants is rated by stepping through them (RATE POSITIONS) instead of re-finding the spot each time. Pure and
// client-safe (no fs), so the compare page and the unit tests share one definition of "same position" and of the stepping.
import type { PickNav, SplatPick } from "./splatPicks";

/** A position saved on its own, without a ranking (positions.jsonl). Ranked views are positions too. */
export interface SavedPosition {
  id: string;
  at: string;
  nav: PickNav;
}
/** One place to look from: every ranked view and saved position whose camera is near-identical, merged. */
export interface Position {
  /** Id of the first view or saved position that made it; stable while that one exists. */
  id: string;
  nav: PickNav;
  /** Ranked views at this place (picks.view). */
  views: string[];
  /** Saved-without-ranking ids at this place. */
  saved: string[];
}

/** How alike two cameras must be to count as one position: within `fraction` of the scene size (largest orbit distance of
 *  the run) and turned less than `deg` degrees apart. TIGHT is the default; the looser ones fold hand-placed repeats of a
 *  view together when the user's "same place" was never pixel-exact. */
export const MERGE = {
  tight: { fraction: 0.01, deg: 3 },
  near: { fraction: 0.05, deg: 10 },
  wide: { fraction: 0.1, deg: 15 },
} as const;
export type MergeLevel = keyof typeof MERGE;

/** Same variants on screen, whatever their order. */
export const setKey = (ids: string[]) => [...ids].sort().join("|");

/** Ids are base36 Date.now() plus 4 random chars, so the first 8 chars order them by creation. */
const idTime = (id: string) => {
  const t = parseInt(id.slice(0, 8), 36);
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
};
const angleDeg = (a: PickNav["quat"], b: PickNav["quat"]) => {
  const dot = Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) / (Math.hypot(...a) * Math.hypot(...b) || 1));
  return (2 * Math.acos(dot) * 180) / Math.PI;
};
export function sameSpot(a: PickNav, b: PickNav, scale: number, tol: { fraction: number; deg: number } = MERGE.tight): boolean {
  const d = Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1], a.pos[2] - b.pos[2]);
  return d <= tol.fraction * scale && angleDeg(a.quat, b.quat) <= tol.deg;
}
const sceneScale = (navs: PickNav[]) => Math.max(1e-6, ...navs.map((n) => n.dist));

/** Every distinct camera of the run in the order first saved. Picks made before any camera move (nav null) have no place to jump to. */
export function buildPositions(picks: SplatPick[], saved: SavedPosition[], level: MergeLevel = "tight"): Position[] {
  const items: { key: string; kind: "view" | "saved"; nav: PickNav }[] = [];
  const seenView = new Set<string>();
  for (const p of picks) {
    if (p.nav && !seenView.has(p.view)) {
      seenView.add(p.view);
      items.push({ key: p.view, kind: "view", nav: p.nav });
    }
  }
  for (const s of saved) items.push({ key: s.id, kind: "saved", nav: s.nav });
  const order = new Map(items.map((it, i) => [it, i]));
  items.sort((a, b) => idTime(a.key) - idTime(b.key) || order.get(a)! - order.get(b)!);
  const scale = sceneScale(items.map((i) => i.nav));
  const out: Position[] = [];
  for (const it of items) {
    const at = out.find((p) => sameSpot(p.nav, it.nav, scale, MERGE[level]));
    if (at) (it.kind === "view" ? at.views : at.saved).push(it.key);
    else out.push({ id: it.key, nav: it.nav, views: it.kind === "view" ? [it.key] : [], saved: it.kind === "saved" ? [it.key] : [] });
  }
  return out;
}

/** The position a camera sits on (index into `positions`), or -1. */
export function positionAt(positions: Position[], nav: PickNav, level: MergeLevel = "tight"): number {
  const scale = sceneScale([nav, ...positions.map((p) => p.nav)]);
  return positions.findIndex((p) => sameSpot(p.nav, nav, scale, MERGE[level]));
}

/** The ranking stored for exactly this set of variants at this position (the latest, if several views merged here). */
export function pickAt(pos: Position, picks: SplatPick[], shown: string[]): SplatPick | undefined {
  const key = setKey(shown);
  return picks.filter((p) => pos.views.includes(p.view) && setKey(p.shown) === key).sort((a, b) => a.at.localeCompare(b.at)).pop();
}

/** Which view to open at a position: the one that already holds a ranking of this set, else the first. */
export function viewFor(pos: Position, picks: SplatPick[], shown: string[]): string | undefined {
  return pickAt(pos, picks, shown)?.view ?? pos.views[0];
}

// --- RATE POSITIONS stepping. An index equal to the number of positions means "done" (the summary). ---

/** Rating starts at the first position not yet ranked for this set (so it resumes); all ranked: from the top. */
export const startIndex = (ranked: boolean[]) => Math.max(0, ranked.indexOf(false));
export const nextIndex = (idx: number, count: number) => Math.min(idx + 1, count);
export const prevIndex = (idx: number, count: number) => Math.max(0, Math.min(idx, count) - 1);
/** Ranking all but one variant ranks them all: the last one can only be last, so rating moves on without that click. */
export const rankComplete = (shownCount: number, rankedCount: number) => shownCount >= 2 && rankedCount >= shownCount - 1;
/** 1-based numbers of the positions with no ranking for this set. */
export const skipped = (ranked: boolean[]) => ranked.flatMap((r, i) => (r ? [] : [i + 1]));
