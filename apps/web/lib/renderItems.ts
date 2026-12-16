// User intent: one definition of the Render Window's cyclable items (authored animation, hero still, bench orbit, turntable
// stills) shared by the Render Window itself and the run page's bottom view strip, so the two always agree on order and labels.

/** One cyclable item: a typed video (authored animation or bench orbit) or a still render frame. Animation and orbit stay DISTINCT. */
export type RenderItem =
  | { kind: "video"; variant: "animation" | "orbit"; src: string }
  | { kind: "still"; src: string; frame: number };

/**
 * Animation (when present) leads, then the hero still, the bench orbit, then the turntable stills. `turns: false` drops those
 * turntable stills (the four automatic renders), for pages that switch views from a strip and have no use for them.
 */
export function renderItems(frames: string[], video: string | null, orbit: string | null, opts: { turns?: boolean } = {}): RenderItem[] {
  const stills = frames.map((src, frame) => ({ kind: "still", src, frame }) as const);
  return [
    ...(video ? ([{ kind: "video", variant: "animation", src: video }] as const) : []),
    ...stills.slice(0, 1),
    ...(orbit ? ([{ kind: "video", variant: "orbit", src: orbit }] as const) : []),
    ...(opts.turns === false ? [] : stills.slice(1)),
  ];
}

export function itemLabel(item: RenderItem): string {
  if (item.kind === "video") return item.variant === "orbit" ? "360° orbit" : "animation";
  return item.frame === 0 ? "hero" : `turn ${String(item.frame).padStart(2, "0")}`;
}

export function itemKey(item: RenderItem): string {
  return item.kind === "video" ? `video-${item.variant}` : item.src;
}

/** The short word under a strip tile. */
export function itemTileLabel(item: RenderItem): string {
  if (item.kind === "video") return item.variant === "orbit" ? "ORBIT" : "VIDEO";
  return item.frame === 0 ? "HERO" : `TURN ${item.frame}`;
}
