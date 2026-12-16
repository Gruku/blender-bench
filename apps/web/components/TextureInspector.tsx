"use client";
// User intent: let a viewer examine the 2D textures that ship inside a GLB (a game-asset task's real product) without leaving the 3D
// viewer: pick one from a list, see where it is used, zoom and pan it, and look at each channel. It is a drawer docked inside a wide 3D
// pane (the canvas gives it room) or, on a narrow pane / phone, a block below the viewer in the page's flow (never over the model). Esc or its
// button closes it. Pure logic lives in lib/textureInspect.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CHANNELS, MAX_ZOOM, MIN_ZOOM, anonymizeEntries, applyChannel, centred, describeTexture, fitScale, summarizeUses, visibleRect, zoomAt,
  type Channel, type PanZoom, type TextureEntry,
} from "@/lib/textureInspect";

export type TextureInspectorState = "loading" | "failed" | "ready";

/** Open inspectors, most recent last: Esc closes only the newest, and only when nothing else (fly mode) owns the key. */
const openStack: symbol[] = [];

/** Draws a small contain-fitted copy of a texture; GPU-compressed ones that cannot be drawn show their format instead. */
function Thumb({ entry }: { entry: TextureEntry }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !entry.previewable) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const s = Math.min(c.width / entry.width, c.height / entry.height);
    const w = Math.max(1, Math.round(entry.width * s));
    const h = Math.max(1, Math.round(entry.height * s));
    ctx.clearRect(0, 0, c.width, c.height);
    try {
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(entry.image as CanvasImageSource, (c.width - w) / 2, (c.height - h) / 2, w, h);
    } catch {
      /* an image the browser cannot draw keeps an empty thumbnail; the large view says why */
    }
  }, [entry]);
  if (!entry.previewable) return <span className="ti-thumb ti-thumb-none" aria-hidden="true">{entry.format}</span>;
  return <canvas className="ti-thumb" ref={ref} width={40} height={40} aria-hidden="true" />;
}

const CHECKER_LIGHT = "#b4b4b4";
const CHECKER_DARK = "#8a8a8a";

/**
 * The selected texture, large: wheel zoom about the pointer, drag to pan, one channel at a time, a checker behind transparency.
 * The canvas is the size of the panel, not of the image: each redraw paints only the visible part straight from the decoded image
 * (no pixel copy for RGB; a channel view reads back just those visible pixels), so an 8K texture costs no more than a small one.
 */
function Preview({ entry, channel, onChannel }: { entry: TextureEntry; channel: Channel; onChannel: (c: Channel) => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const checkerRef = useRef<{ dpr: number; pattern: CanvasPattern } | null>(null);
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<PanZoom>({ scale: 1, x: 0, y: 0 });
  const [touched, setTouched] = useState(false);
  // A newly picked texture starts fitted, whatever the previous one was zoomed to.
  const lastId = useRef(entry.id);
  if (lastId.current !== entry.id) {
    lastId.current = entry.id;
    if (touched) setTouched(false);
  }
  const [problem, setProblem] = useState<string | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const read = () => setBox((b) => (b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = useCallback(() => {
    setTouched(false);
    setView(centred(entry.width, entry.height, box.w, box.h, fitScale(entry.width, entry.height, box.w, box.h)));
  }, [entry.width, entry.height, box.w, box.h]);
  // Until the person moves it, the whole image follows the panel's size (and a newly picked texture starts fitted).
  useEffect(() => {
    if (!touched && box.w > 0 && box.h > 0) setView(centred(entry.width, entry.height, box.w, box.h, fitScale(entry.width, entry.height, box.w, box.h)));
  }, [touched, entry.id, entry.width, entry.height, box.w, box.h]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const c = canvasRef.current;
      if (!c || !entry.previewable || box.w === 0 || box.h === 0) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = Math.round(box.w * dpr);
      const H = Math.round(box.h * dpr);
      if (c.width !== W) c.width = W;
      if (c.height !== H) c.height = H;
      const ctx = c.getContext("2d", { willReadFrequently: channel !== "rgb" });
      if (!ctx) return;
      ctx.clearRect(0, 0, W, H);
      const r = visibleRect(view, entry.width, entry.height, box.w, box.h);
      if (!r) return;
      const dx = Math.round(r.dx * dpr);
      const dy = Math.round(r.dy * dpr);
      const dw = Math.max(1, Math.round(r.dw * dpr));
      const dh = Math.max(1, Math.round(r.dh * dpr));
      try {
        if (channel === "rgb") {
          // The checker is painted only under the image, then the image over it, so transparency shows.
          if (checkerRef.current?.dpr !== dpr) {
            const sq = Math.round(8 * dpr);
            const tile = document.createElement("canvas");
            tile.width = tile.height = sq * 2;
            const t = tile.getContext("2d");
            const pattern = t && ctx.createPattern(tile, "repeat");
            if (t && pattern) {
              t.fillStyle = CHECKER_DARK;
              t.fillRect(0, 0, sq * 2, sq * 2);
              t.fillStyle = CHECKER_LIGHT;
              t.fillRect(0, 0, sq, sq);
              t.fillRect(sq, sq, sq, sq);
              checkerRef.current = { dpr, pattern };
            }
          }
          if (checkerRef.current) {
            ctx.fillStyle = checkerRef.current.pattern;
            ctx.fillRect(dx, dy, dw, dh);
          }
        }
        ctx.imageSmoothingEnabled = view.scale < 2;
        ctx.drawImage(entry.image as CanvasImageSource, r.sx, r.sy, r.sw, r.sh, dx, dy, dw, dh);
        if (channel !== "rgb") {
          const px = ctx.getImageData(dx, dy, dw, dh);
          px.data.set(applyChannel(px.data, channel));
          ctx.putImageData(px, dx, dy);
        }
        setProblem(null);
      } catch {
        setProblem("The browser cannot read this image's pixels.");
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [entry, channel, view, box]);

  const zoomBy = useCallback((factor: number, cx = box.w / 2, cy = box.h / 2) => {
    setTouched(true);
    setView((v) => zoomAt(v, factor, cx, cy));
  }, [box.w, box.h]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomBy(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  const pct = Math.round(view.scale * 100);
  if (!entry.previewable) {
    return (
      <div className="ti-nopreview" data-testid="ti-nopreview">
        {entry.format === "KTX2"
          ? "This texture is GPU-compressed (KTX2); the browser cannot show its pixels."
          : "The browser cannot show this image's pixels."}
      </div>
    );
  }
  return (
    <>
      <div className="ti-tools">
        <div className="ti-group" role="group" aria-label="Channel">
          {CHANNELS.map((c) => (
            <button key={c.key} type="button" className={channel === c.key ? "bl-btn viewer-setting on" : "bl-btn viewer-setting"} aria-pressed={channel === c.key} title={c.title} data-channel={c.key} onClick={() => onChannel(c.key)}>
              {c.label}
            </button>
          ))}
        </div>
        <div className="ti-group" role="group" aria-label="Zoom">
          <button type="button" className="bl-btn viewer-setting" aria-label="Zoom out" title="Zoom out" disabled={view.scale <= MIN_ZOOM} onClick={() => zoomBy(1 / 1.5)}>−</button>
          <span className="ti-zoom" aria-live="polite" data-testid="ti-zoom">{pct}%</span>
          <button type="button" className="bl-btn viewer-setting" aria-label="Zoom in" title="Zoom in" disabled={view.scale >= MAX_ZOOM} onClick={() => zoomBy(1.5)}>+</button>
          <button type="button" className="bl-btn viewer-setting" title="Fit the whole image in the panel" onClick={fit}>FIT</button>
          <button type="button" className="bl-btn viewer-setting" title="One image pixel per screen pixel" onClick={() => { setTouched(true); setView(centred(entry.width, entry.height, box.w, box.h, 1)); }}>1:1</button>
        </div>
      </div>
      <div
        className="ti-view"
        ref={boxRef}
        tabIndex={0}
        role="img"
        aria-label={`${entry.name}, ${describeTexture(entry)}. Drag to pan, wheel or plus and minus to zoom, 0 to fit.`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = { px: e.clientX, py: e.clientY, x: viewRef.current.x, y: viewRef.current.y };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          setTouched(true);
          setView((v) => ({ ...v, x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }));
        }}
        onPointerUp={() => { dragRef.current = null; }}
        onPointerCancel={() => { dragRef.current = null; }}
        onDoubleClick={fit}
        onKeyDown={(e) => {
          if (e.key === "+" || e.key === "=") zoomBy(1.5);
          else if (e.key === "-") zoomBy(1 / 1.5);
          else if (e.key === "0") fit();
          else return;
          e.preventDefault();
        }}
      >
        <canvas ref={canvasRef} className="ti-canvas" />
        {problem && <div className="ti-problem">{problem}</div>}
      </div>
    </>
  );
}

const MESSAGES: Record<Exclude<TextureInspectorState, "ready">, string> = {
  loading: "Textures are read from the full scene. Waiting for it to finish loading…",
  failed: "The full scene did not load, so its textures cannot be listed.",
};


export default function TextureInspector({
  entries: raw,
  state,
  layout,
  sideWidth,
  anonymous = false,
  onClose,
}: {
  entries: TextureEntry[] | null;
  state: TextureInspectorState;
  /** side: inside the 3D pane, which has made room; sheet: a block below the viewer in normal page flow, for narrow panes and phones. */
  layout: "side" | "sheet";
  sideWidth: number;
  /** Blind vote: show generic names ("Texture 2", "Material 1"); the real ones are authored by the model under test. */
  anonymous?: boolean;
  onClose: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [channel, setChannel] = useState<Channel>("rgb");
  const [listOpen, setListOpen] = useState(true);
  const closeRef = useRef<HTMLButtonElement>(null);
  const list = useMemo(() => (raw ? (anonymous ? anonymizeEntries(raw) : raw) : []), [raw, anonymous]);
  const selected = list.find((e) => e.id === selectedId) ?? list[0] ?? null;

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);
  // Below the viewer, off screen on a phone: bring the panel into view when it opens.
  const rootRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (layout === "sheet") rootRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [layout]);
  // Esc closes the newest open inspector only (not one in a hidden pane, not while fly mode owns the pointer).
  useEffect(() => {
    const id = Symbol("texture-inspector");
    openStack.push(id);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || openStack[openStack.length - 1] !== id || document.pointerLockElement) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      openStack.splice(openStack.indexOf(id), 1);
    };
  }, [onClose]);

  if (typeof document === "undefined") return null;
  const panel = (
    <aside ref={rootRef} className={`ti ti-${layout}`} style={layout === "side" ? { width: sideWidth } : undefined} role="dialog" aria-label="Texture inspector" data-testid="texture-inspector" data-layout={layout}>
      <div className="ti-head">
        <b>TEXTURES</b>
        {state === "ready" && <span className="ti-count" data-testid="ti-count">{list.length === 0 ? "none" : `${list.length} image${list.length === 1 ? "" : "s"}`}</span>}
        {state === "ready" && list.length > 1 && (
          <button type="button" className={listOpen ? "bl-btn viewer-setting on" : "bl-btn viewer-setting"} aria-pressed={listOpen} onClick={() => setListOpen((v) => !v)} title="Show or hide the list of textures to give the picture more room" data-testid="ti-list-toggle">
            LIST
          </button>
        )}
        <button type="button" className="bl-btn viewer-setting ti-close" ref={closeRef} onClick={onClose} aria-label="Close texture inspector" title="Close (Esc)">
          CLOSE ✕
        </button>
      </div>
      {state !== "ready" ? (
        <p className="ti-msg" role="status" data-testid="ti-state">{MESSAGES[state]}</p>
      ) : list.length === 0 ? (
        <p className="ti-msg" role="status" data-testid="ti-empty">
          <b>No textures: materials are flat colours.</b>
          <br />
          This GLB carries no images, so there is nothing to inspect; every material is a plain colour value.
        </p>
      ) : (
        <div className="ti-body">
          {listOpen && (
            <ul className="ti-list" aria-label="Textures in this GLB">
              {list.map((e) => (
                <li key={e.id}>
                  <button
                    type="button"
                    className={selected?.id === e.id ? "ti-item on" : "ti-item"}
                    aria-pressed={selected?.id === e.id}
                    onClick={() => setSelectedId(e.id)}
                    title={`${e.name}\n${summarizeUses(e.uses).replaceAll(" | ", "\n")}`}
                    data-testid="ti-item"
                  >
                    <Thumb entry={e} />
                    <span className="ti-item-text">
                      <span className="ti-item-name">{e.name}</span>
                      <span className="ti-item-uses">{summarizeUses(e.uses)}</span>
                      <span className="ti-item-facts">{describeTexture(e)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {selected && (
            <div className="ti-detail" data-testid="ti-detail">
              <div className="ti-meta">
                <b data-testid="ti-selected">{selected.name}</b>
                <span>{describeTexture(selected)}{selected.colorSpace ? ` · ${selected.colorSpace}` : ""}</span>
              </div>
              <ul className="ti-uses" aria-label="Where it is used">
                {selected.uses.map((u) => (
                  <li key={`${u.slot}::${u.material}`}><b>{u.slot}</b> on {u.material}</li>
                ))}
              </ul>
              <Preview entry={selected} channel={channel} onChannel={setChannel} />
            </div>
          )}
        </div>
      )}
    </aside>
  );
  return panel;
}
