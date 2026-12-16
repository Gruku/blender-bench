// User intent: remember how the splat variants rank (1st, 2nd, ...) from a given camera view, so the rankings can be tallied later and
// mapped back to the part of the scene they were made at (to tune view counts, samples and the planner).
import fs from "node:fs";
import path from "node:path";
import { SAFE_SEGMENT } from "./splatInspect";
import { setKey, type SavedPosition } from "./splatPositions";

export interface PickNav {
  pos: [number, number, number];
  quat: [number, number, number, number];
  dist: number;
}
export interface SplatPick {
  id: string;
  at: string;
  /** The saved camera view this ranking belongs to. One view holds one ranking per set of variants on screen. */
  view: string;
  /** Best first. Variants on screen that were left unranked are in `shown` only. */
  ranking: string[];
  /** Every variant that was on screen when the pick was made. */
  shown: string[];
  /** Shared camera at the time of the pick; null when the camera was never moved from the start view. */
  nav: PickNav | null;
}

const MAX_SHOWN = 12;
const nums = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every((x) => typeof x === "number" && Number.isFinite(x));

function picksFile(runsDir: string, run: string): string | null {
  if (!SAFE_SEGMENT.test(run)) return null;
  const dir = path.join(runsDir, run, "splat_bench");
  return fs.existsSync(dir) ? path.join(dir, "picks.jsonl") : null;
}

export function readPicks(runsDir: string, run: string): SplatPick[] {
  const f = picksFile(runsDir, run);
  if (!f || !fs.existsSync(f)) return [];
  const out: SplatPick[] = [];
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const p = JSON.parse(line) as SplatPick;
      out.push({ ...p, view: p.view ?? p.id });
    } catch {
      // a torn line is skipped, the rest of the log still counts
    }
  }
  return out;
}

export { setKey };

function shapeNav(raw: unknown): PickNav | null {
  const n = raw as { pos?: unknown; quat?: unknown; dist?: unknown } | null;
  if (!n || !nums(n.pos, 3) || !nums(n.quat, 4) || typeof n.dist !== "number" || !Number.isFinite(n.dist)) return null;
  return { pos: n.pos as PickNav["pos"], quat: n.quat as PickNav["quat"], dist: n.dist };
}

// Positions saved without a ranking live beside the picks; a ranked view is a position too (see lib/splatPositions.ts).
const positionsFile = (runsDir: string, run: string) => {
  const f = picksFile(runsDir, run);
  return f && path.join(path.dirname(f), "positions.jsonl");
};

export function readPositions(runsDir: string, run: string): SavedPosition[] {
  const f = positionsFile(runsDir, run);
  if (!f || !fs.existsSync(f)) return [];
  const out: SavedPosition[] = [];
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    try {
      const p = JSON.parse(line) as SavedPosition;
      if (p?.id && shapeNav(p.nav)) out.push(p);
    } catch {
      // a torn or blank line is skipped
    }
  }
  return out;
}

export function addPosition(runsDir: string, run: string, rawNav: unknown): SavedPosition | null {
  const f = positionsFile(runsDir, run);
  const nav = shapeNav(rawNav);
  if (!f || !nav) return null;
  const pos: SavedPosition = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, at: new Date().toISOString(), nav };
  fs.appendFileSync(f, JSON.stringify(pos) + "\n");
  return pos;
}

export function removePosition(runsDir: string, run: string, id: string): boolean {
  const f = positionsFile(runsDir, run);
  if (!f) return false;
  const all = readPositions(runsDir, run);
  const kept = all.filter((p) => p.id !== id);
  if (kept.length === all.length) return false;
  fs.writeFileSync(f, kept.map((p) => JSON.stringify(p) + "\n").join(""));
  return true;
}

export function shapePick(raw: unknown): Omit<SplatPick, "id" | "at" | "view"> | null {
  const r = raw as { ranking?: unknown; shown?: unknown; nav?: { pos?: unknown; quat?: unknown; dist?: unknown } | null };
  if (!r || !Array.isArray(r.ranking) || !Array.isArray(r.shown)) return null;
  const shown = r.shown.filter((s): s is string => typeof s === "string" && SAFE_SEGMENT.test(s));
  if (shown.length < 2 || shown.length > MAX_SHOWN || shown.length !== r.shown.length) return null;
  const ranking = r.ranking.filter((s): s is string => typeof s === "string" && shown.includes(s));
  if (!ranking.length || ranking.length !== r.ranking.length || new Set(ranking).size !== ranking.length) return null;
  const nav = r.nav == null ? null : shapeNav(r.nav);
  if (r.nav != null && !nav) return null;
  return { ranking, shown, nav };
}

const save = (f: string, picks: SplatPick[]) => fs.writeFileSync(f, picks.map((p) => JSON.stringify(p) + "\n").join(""));

/** Store a ranking. With `view` it re-ranks that saved view (same camera; replaces its ranking of the same variant set);
 *  without, it opens a new view at the given camera. */
export function addPick(runsDir: string, run: string, raw: unknown): SplatPick | null {
  const f = picksFile(runsDir, run);
  const shaped = shapePick(raw);
  if (!f || !shaped) return null;
  const view = (raw as { view?: unknown }).view;
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const at = new Date().toISOString();
  if (view == null) {
    const pick: SplatPick = { id, at, view: id, ...shaped };
    fs.appendFileSync(f, JSON.stringify(pick) + "\n");
    return pick;
  }
  const all = readPicks(runsDir, run);
  const first = all.find((p) => p.view === view);
  if (typeof view !== "string" || !first) return null;
  const pick: SplatPick = { id, at, view, ...shaped, nav: first.nav };
  save(f, [...all.filter((p) => !(p.view === view && setKey(p.shown) === setKey(pick.shown))), pick]);
  return pick;
}

/** Remove one ranking by id, or with `byView` every ranking of a view. */
export function removePick(runsDir: string, run: string, id: string, byView = false): boolean {
  const f = picksFile(runsDir, run);
  if (!f) return false;
  const all = readPicks(runsDir, run);
  const kept = all.filter((p) => (byView ? p.view : p.id) !== id);
  if (kept.length === all.length) return false;
  save(f, kept);
  return true;
}
