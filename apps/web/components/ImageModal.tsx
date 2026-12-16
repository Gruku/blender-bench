"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import SceneViewerLazy from "./SceneViewerLazy";
import type { ShadingMode } from "@/lib/sceneShading";
import type { SceneSource } from "@/lib/sceneSource";
import { useEmbedPolicy } from "./EmbedPolicy";

type OpenImage = (src: string, alt?: string) => void;
/** Props for the fullscreen 3D viewer modal — mirror a SceneViewer's own props. */
export type SceneModalProps = {
  src: string;
  previewSrc?: string | null;
  label: string;
  orbitSrc?: string | null;
  heroCameraSrc?: string | null;
  initialMode?: ShadingMode;
  initialSource?: SceneSource;
  initialWire?: boolean;
  /** Blind vote: the texture inspector shows generic names (see SceneViewer). */
  blindLabels?: boolean;
};
type OpenScene = (props: SceneModalProps) => void;
type Ctx = { open: OpenImage; openScene: OpenScene; isOpen: boolean };

// Default is a no-op so a stray <RenderWindow>/<SceneViewer> outside a provider
// never crashes (it just won't open a modal). Every surface that shows render or
// 3D windows wraps its tree in <ImageModalProvider>; consumers read `isOpen` to
// gate their own hotkeys. `isOpen` is true for EITHER the image lightbox or the
// fullscreen 3D modal, so the vote booth suspends its keys for both.
const ImageModalContext = createContext<Ctx>({ open: () => {}, openScene: () => {}, isOpen: false });

export function useImageModal(): Ctx {
  return useContext(ImageModalContext);
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/**
 * One shared full-res image lightbox for the whole subtree: dark backdrop, Era
 * retro window chrome, wheel-zoom (anchored on the cursor), drag-to-pan, and
 * +/−/reset controls. Esc or a backdrop click closes it. While open it owns the
 * keyboard (Esc), and `isOpen` lets sibling surfaces (the vote booth) suspend
 * their own shortcuts so a keypress meant for the modal never records a vote.
 */
export function ImageModalProvider({ children }: { children: ReactNode }) {
  const [img, setImg] = useState<{ src: string; alt: string } | null>(null);
  const [scene, setScene] = useState<SceneModalProps | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  // A fixed overlay would be centred in the whole (possibly auto-sized, very tall) iframe, out of the visitor's sight:
  // inside an embed the full-size render opens in a new tab instead.
  const { embed } = useEmbedPolicy();
  const open = useCallback<OpenImage>((src, alt = "render") => {
    if (embed) {
      window.open(src, "_blank", "noopener");
      return;
    }
    setImg({ src, alt });
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [embed]);

  const openScene = useCallback<OpenScene>((props) => {
    setScene(props);
  }, []);

  const close = useCallback(() => {
    setImg(null);
    dragRef.current = null;
  }, []);

  const closeScene = useCallback(() => setScene(null), []);

  const reset = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const anyOpen = img !== null || scene !== null;

  // Esc closes whichever modal is open; the listener is only live while one is,
  // so it never shadows other pages' Esc handling. Capture phase + stopPropagation
  // keeps the keypress from also reaching the booth's global vote handler on the
  // same event (and, for the 3D modal, from any viewer key handlers below it).
  useEffect(() => {
    if (!anyOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        closeScene();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [anyOpen, close, closeScene]);

  // Lock page scroll while either modal is open. React's synthetic onWheel is
  // passive in the browser's eyes, so its preventDefault can't stop the page from
  // scrolling under the modal — freezing the body is the reliable fix (wheel then
  // only drives the zoom / orbit handlers).
  useEffect(() => {
    if (!anyOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [anyOpen]);

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    setZoom((z) => clampZoom(z * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (zoom <= 1) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    setPan({ x: d.px + (e.clientX - d.x), y: d.py + (e.clientY - d.y) });
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  return (
    <ImageModalContext.Provider value={{ open, openScene, isOpen: anyOpen }}>
      {children}
      {scene && (
        <div
          className="scene-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`3D Viewport — ${scene.label}`}
          onClick={closeScene}
        >
          <div className="scene-modal-win" onClick={(e) => e.stopPropagation()}>
            <div className="scene-modal-title">
              <span className="imw-name">3D Viewport — {scene.label}</span>
              <span className="imw-ctl">
                <button className="bl-btn hot" onClick={closeScene} aria-label="close">
                  &#10005;
                </button>
              </span>
            </div>
            <div className="scene-modal-body">
              {/* Independent viewer instance (its own fresh GLB load — acceptable
                  perf for an on-demand, one-at-a-time fullscreen inspect). `inModal`
                  makes it ignore the isOpen gate so its own Z/numpad/pie keys work,
                  and drops its expand button so the modal can't nest. */}
              <SceneViewerLazy
                src={scene.src}
                previewSrc={scene.previewSrc}
                label={scene.label}
                orbitSrc={scene.orbitSrc}
                heroCameraSrc={scene.heroCameraSrc}
                initialMode={scene.initialMode}
                initialSource={scene.initialSource}
                initialWire={scene.initialWire}
                blindLabels={scene.blindLabels}
                inModal
              />
            </div>
            <div className="img-modal-foot">
              orbit/zoom/pan · Z tap/hold shading · numpad 1/3/7/0 · . frame · Esc to close
            </div>
          </div>
        </div>
      )}
      {img && (
        <div className="img-modal" role="dialog" aria-modal="true" aria-label={img.alt} onClick={close}>
          <div className="img-modal-win" onClick={(e) => e.stopPropagation()}>
            <div className="img-modal-title">
              <span className="imw-name">Render — {img.alt}</span>
              <span className="imw-ctl">
                <button className="bl-btn" onClick={() => setZoom((z) => clampZoom(z / 1.4))} aria-label="zoom out">
                  &#8722;
                </button>
                <button className="bl-btn" onClick={reset} aria-label="reset zoom">
                  {Math.round(zoom * 100)}%
                </button>
                <button className="bl-btn" onClick={() => setZoom((z) => clampZoom(z * 1.4))} aria-label="zoom in">
                  +
                </button>
                <button className="bl-btn hot" onClick={close} aria-label="close">
                  &#10005;
                </button>
              </span>
            </div>
            <div
              className={`img-modal-body${zoom > 1 ? " zoomed" : ""}`}
              onWheel={onWheel}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                className="img-modal-img"
                src={img.src}
                alt={img.alt}
                draggable={false}
                style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
              />
            </div>
            <div className="img-modal-foot">scroll to zoom · drag to pan · Esc to close</div>
          </div>
        </div>
      )}
    </ImageModalContext.Provider>
  );
}
