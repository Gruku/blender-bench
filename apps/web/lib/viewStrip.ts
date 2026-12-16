// User intent: the run page's bottom strip is where the view is chosen (video, hero, orbit, 3D, SPLAT). This is the pure
// half: which tiles exist for a run, which are lit for the layout on screen, and what a click does, so the strip stays a thin view.
import type { ViewChoice, ViewLayout } from "@/lib/autoView";

export type StripFacts = {
  hasGlb: boolean;
  hasSplat: boolean;
  /** The splat finished while the page was open and waits to be accepted. */
  splatOffered: boolean;
  /** The run's splat is still being made (the page watches for it). */
  splatPending: boolean;
};

export type ViewTile = { kind: "3d" | "splat"; enabled: boolean; note?: string; title: string };

/** The 3D / SPLAT tiles a run gets: only views that exist, or are on their way (shown disabled, with the reason). */
export function viewTiles(f: StripFacts): ViewTile[] {
  const tiles: ViewTile[] = [];
  if (f.hasGlb) tiles.push({ kind: "3d", enabled: true, title: "Live 3D scene (the exported GLB)" });
  if (f.hasSplat || f.splatOffered) tiles.push({ kind: "splat", enabled: true, title: "Gaussian-splat view of the finished scene" });
  else if (f.splatPending) tiles.push({ kind: "splat", enabled: false, note: "none yet", title: "No splat for this run yet; it appears here if the runner finishes one while this page is open" });
  return tiles;
}

export type StripActive = { item: boolean; threeD: boolean; splat: boolean };

/** Which tiles are lit: the render window's item when it is on screen, the viewport's medium when it is. */
export function stripActive(layout: ViewLayout, viewportSplat: boolean): StripActive {
  const viewport = layout === "3d" || layout === "both" || layout === "splat";
  return { item: layout === "2d" || layout === "both", threeD: viewport && !viewportSplat, splat: viewport && viewportSplat };
}

/**
 * The view choice a tile click asks for, or null when the screen already shows it or can be changed in place: BOTH keeps
 * showing both for every tile (a media tile changes which render the window holds; the 3D / SPLAT tiles swap the
 * viewport's medium, which the caller does), and the 3D tile while the viewport already is 3D does nothing.
 */
export function pickMode(tile: "item" | "3d" | "splat", layout: ViewLayout, viewportSplat: boolean): ViewChoice | null {
  const on = stripActive(layout, viewportSplat);
  if (layout === "both") return null;
  if (tile === "item") return on.item ? null : "2d";
  if (tile === "3d") return on.threeD ? null : "3d";
  return on.splat ? null : "splat";
}
