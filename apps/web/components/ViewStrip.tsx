"use client";
// User intent: the run page's way to change what the big window shows. One strip under the windows holds a tile per
// view the run has (video, hero, orbit, 3D, SPLAT); the lit tile is what is on screen, and a tile that cannot open yet says why.
import { useId } from "react";
import { imageUrl } from "@/lib/imageUrl";
import { itemKey, itemLabel, itemTileLabel, type RenderItem } from "@/lib/renderItems";
import type { StripActive, ViewTile } from "@/lib/viewStrip";

function CubeIcon() {
  return (
    <svg className="vs-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2.5 21 7.5v9L12 21.5 3 16.5v-9z" />
      <path d="M3 7.5l9 5 9-5M12 12.5v9" />
    </svg>
  );
}

function SplatIcon() {
  return (
    <svg className="vs-icon" viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
      <circle cx="7" cy="8" r="3.2" opacity=".55" />
      <circle cx="16" cy="7" r="2.4" opacity=".8" />
      <circle cx="12" cy="14" r="4" opacity=".65" />
      <circle cx="19" cy="16" r="2.6" opacity=".9" />
      <circle cx="6" cy="18" r="2" />
    </svg>
  );
}

export default function ViewStrip({
  items,
  index,
  poster,
  active,
  tiles,
  onItem,
  onTile,
  onIntent,
}: {
  items: RenderItem[];
  index: number;
  /** The hero frame: the poster under video tiles. */
  poster: string | undefined;
  active: StripActive;
  tiles: ViewTile[];
  onItem: (i: number) => void;
  onTile: (kind: "3d" | "splat") => void;
  /** The pointer is on the 3D tile: the user may be about to ask for 3D. */
  onIntent?: () => void;
}) {
  const noteId = useId();
  if (items.length + tiles.length < 2) return null;
  return (
    <div className="view-strip" role="group" aria-label="Views">
      {items.map((item, idx) => {
        const on = active.item && idx === index;
        return (
          <button
            key={itemKey(item)}
            type="button"
            className={`vs-tile${on ? " on" : ""}`}
            onClick={() => onItem(idx)}
            aria-label={`show ${itemLabel(item)}`}
            aria-pressed={on}
            title={`Show the ${itemLabel(item)} in the Render Window`}
          >
            <span className="vs-pic">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {(item.kind === "video" ? poster : item.src) && <img loading="lazy" decoding="async" src={imageUrl((item.kind === "video" ? poster : item.src)!, 160)} alt="" />}
              {item.kind === "video" && <span className="vs-play" aria-hidden="true">&#9658;</span>}
            </span>
            <span className="vs-name">{itemTileLabel(item)}</span>
          </button>
        );
      })}
      {tiles.map((t) => {
        const on = t.kind === "3d" ? active.threeD : active.splat;
        const name = t.kind === "3d" ? "3D" : "SPLAT";
        return (
          <button
            key={t.kind}
            type="button"
            className={`vs-tile vs-view${on ? " on" : ""}`}
            onClick={() => onTile(t.kind)}
            onMouseEnter={t.kind === "3d" ? onIntent : undefined}
            onFocus={t.kind === "3d" ? onIntent : undefined}
            disabled={!t.enabled}
            aria-label={`show ${name}${t.enabled ? "" : " (not ready)"}`}
            aria-pressed={on}
            title={t.title}
            aria-describedby={t.note ? `${noteId}-${t.kind}` : undefined}
          >
            <span className="vs-pic vs-icon-box">{t.kind === "3d" ? <CubeIcon /> : <SplatIcon />}</span>
            <span className="vs-name">{name}</span>
            {t.note && <span id={`${noteId}-${t.kind}`} className="vs-note">{t.note}</span>}
          </button>
        );
      })}
    </div>
  );
}
