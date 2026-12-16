// User intent: one place decides how scenes are listed in the scene picker (search, category/animated/delivery filters,
// archived/calibration/untracked kept out of the main list, sort orders) so the Sandbox and the Gallery pick scenes alike.
// Pure and client-safe; the server half that builds the entries is lib/sceneEntries.ts.

export type SceneStatus = "active" | "calibration" | "archived" | "untracked";

export type SceneEntry = {
  id: string;
  title: string;
  category: string;
  /** Runs of this scene (what the page counts: all runs, or the ones shown). */
  runs: number;
  /** "untracked" = runs exist but no task file does (e.g. engine4d-*). */
  status: SceneStatus;
  animated: boolean;
  /** "video" = an animated version (picked only by the unfiltered list; the filter chips are scene / glb). */
  deliverable: "scene" | "glb" | "video";
  /** Hero render URL (/api/renders/...), null when no run has one. */
  thumb: string | null;
  /** Inline 24 px WebP of the hero, painted before the thumbnail arrives. */
  lqip: string | null;
  /** Stamp of the newest run, sortable text ("" when unknown). */
  newest: string;
  /** Sandbox only: every selected model ran this scene (the check mark). */
  matchup?: boolean;
};

export type SceneSort = "runs" | "az" | "newest";
export const SCENE_SORTS: { id: SceneSort; label: string }[] = [
  { id: "runs", label: "MOST RUNS" },
  { id: "az", label: "A–Z" },
  { id: "newest", label: "NEWEST" },
];

export type SceneFilters = {
  query: string;
  /** Selected categories; empty = all. */
  categories: string[];
  animatedOnly: boolean;
  /** Selected deliverables; empty or both = any. */
  deliverables: ("scene" | "glb")[];
  matchOnly: boolean;
  /** Include archived / calibration / untracked scenes (hidden by default). */
  showInternal: boolean;
};

export const NO_FILTERS: SceneFilters = {
  query: "",
  categories: [],
  animatedOnly: false,
  deliverables: [],
  matchOnly: false,
  showInternal: false,
};

export type SceneGroup = { key: "main" | SceneStatus; label: string; entries: SceneEntry[] };

export const INTERNAL_LABEL: Record<Exclude<SceneStatus, "active">, string> = {
  calibration: "CALIBRATION — not dealt into voting",
  archived: "ARCHIVED — retired tasks",
  untracked: "NO TASK FILE — internal ids",
};

/** Archived, calibration and task-less scenes: real runs, but not what a visitor browses for. */
export function isInternalScene(e: Pick<SceneEntry, "status">): boolean {
  return e.status !== "active";
}

/** Every whitespace-separated word must appear in the title, id or category (case-insensitive). */
export function matchesQuery(e: Pick<SceneEntry, "id" | "title" | "category">, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${e.title} ${e.id} ${e.category}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** True when any filter narrows the list (the query counts; the internal toggle does not). */
export function filtersActive(f: SceneFilters): boolean {
  return !!f.query.trim() || f.categories.length > 0 || f.animatedOnly || f.deliverables.length === 1 || f.matchOnly;
}

function passes(e: SceneEntry, f: SceneFilters): boolean {
  if (!matchesQuery(e, f.query)) return false;
  if (f.categories.length && !f.categories.includes(e.category)) return false;
  if (f.animatedOnly && !e.animated) return false;
  if (f.deliverables.length === 1 && e.deliverable !== f.deliverables[0]) return false;
  if (f.matchOnly && !e.matchup) return false;
  return true;
}

const byTitle = (a: SceneEntry, b: SceneEntry) =>
  a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function sortScenes(entries: SceneEntry[], sort: SceneSort): SceneEntry[] {
  const out = entries.slice();
  if (sort === "az") return out.sort(byTitle);
  if (sort === "newest") return out.sort((a, b) => (a.newest < b.newest ? 1 : a.newest > b.newest ? -1 : byTitle(a, b)));
  // Most runs first, then id: the order the sandbox PREV / NEXT steppers walk, so the picker's default list matches them.
  return out.sort((a, b) => b.runs - a.runs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Categories with how many scenes each holds (within `entries`), biggest first, blanks dropped. */
export function categoryCounts(entries: SceneEntry[]): { category: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const e of entries) if (e.category) counts.set(e.category, (counts.get(e.category) ?? 0) + 1);
  return [...counts].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || (a.category < b.category ? -1 : 1));
}

export type SceneView = {
  groups: SceneGroup[];
  /** Flat display order, what the arrow keys walk. */
  flat: SceneEntry[];
  shown: number;
  /** Matching scenes kept out because the internal toggle is off. */
  hiddenInternal: number;
  /** All internal scenes, for the toggle's label. */
  internalTotal: number;
};

/** Filter, sort and group: the active scenes first, then (only when asked, or when the current one is internal) each internal kind under its own heading. */
export function viewScenes(entries: SceneEntry[], f: SceneFilters, sort: SceneSort, currentId?: string | null): SceneView {
  const matching = entries.filter((e) => passes(e, f));
  const main = sortScenes(matching.filter((e) => !isInternalScene(e)), sort);
  const internal = matching.filter(isInternalScene);
  const internalShown = f.showInternal ? internal : internal.filter((e) => e.id === currentId);
  const groups: SceneGroup[] = [];
  if (main.length) groups.push({ key: "main", label: "", entries: main });
  for (const key of ["calibration", "archived", "untracked"] as const) {
    const list = sortScenes(internalShown.filter((e) => e.status === key), sort);
    if (list.length) groups.push({ key, label: INTERNAL_LABEL[key], entries: list });
  }
  const flat = groups.flatMap((g) => g.entries);
  return {
    groups,
    flat,
    shown: flat.length,
    hiddenInternal: internal.length - internalShown.length,
    internalTotal: entries.filter(isInternalScene).length,
  };
}

/** Toggle `value` in a list, keeping the order stable. */
export function toggled<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

/** Move the active index by `delta`, clamped to the list (no wrap: the ends are felt). -1 when empty. */
export function moveActive(index: number, delta: number, length: number): number {
  if (length <= 0) return -1;
  if (index < 0) return delta > 0 ? 0 : length - 1;
  return Math.max(0, Math.min(length - 1, index + delta));
}

type HeroRun = { id: string; status: string; doneDeclared: boolean; renderFiles: string[]; repair?: unknown };

/** The run whose render stands for a scene: newest ok run that declared done and has a render, else any ok with a render, else any with a render. `runs` is newest-first. */
export function pickHeroRun<T extends HeroRun>(runs: T[]): T | null {
  const withRender = runs.filter((r) => r.renderFiles.length > 0);
  return (
    withRender.find((r) => r.status === "ok" && r.doneDeclared) ??
    withRender.find((r) => r.status === "ok") ??
    withRender[0] ??
    null
  );
}
