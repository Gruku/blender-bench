"use client";
// User intent: a SPLAT view beside the GLB in the run viewer, because splats keep the sky, emissive light and
// mood the GLB loses. It opens on the run's hero image (the poster), MATERIALISES the splat over it as soon as the
// first level is drawn, shows honest two-stage loading, then navigates freely (orbit, pan, zoom, fly, RESET VIEW)
// and turns slowly when left alone. Streams runs/<id>/splat/lod with PlayCanvas, loaded lazily.
import { useEffect, useRef, useState } from "react";
import { parseHeroCamera } from "@/lib/heroCamera";
import { parseLodSizes, type LoadProgress } from "@/lib/splatLoad";
import { parseSplatFrame, splatAssetUrls } from "@/lib/splatView";
import ViewerLoading from "./ViewerLoading";
import ViewerToolsToggle from "./ViewerToolsToggle";
import SplatAnchors from "./SplatAnchors";
import SplatLoadProgress from "./SplatLoadProgress";
import type { FlyUi, SplatController } from "./splatEngine";
import type { NavState } from "@/lib/splatNav";

/** Mirrors the camera between viewers on one page (dev variant compare): each publishes its moves, takes the others'. */
export type SplatSync = {
  id: string;
  publish: (from: string, nav: NavState) => void;
  subscribe: (id: string, fn: (nav: NavState) => void) => () => void;
  /** Told the viewer's start camera once it is known. */
  init?: (nav: NavState) => void;
};

type Status = "loading" | "ready" | "error";

/** The run's hero image under the canvas: a blurred inline LQIP paints with the HTML, the WebP srcset follows. */
export type SplatPoster = { src: string; srcSet?: string; lqip?: string | null };

const getJson = (url: string | null | undefined): Promise<unknown> =>
  url ? fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null) : Promise.resolve(null);

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export default function SplatViewer({
  splatSrc,
  poster = null,
  label,
  active = true,
  sync,
  autoRotate = true,
  anchors,
}: {
  /** Route base: `/api/splat/<run>` or the blind `/api/vote-splat/<token>`. */
  splatSrc: string;
  poster?: SplatPoster | null;
  label: string;
  /** False while the page has not yet read the saved view mode: show the poster, boot nothing. */
  active?: boolean;
  sync?: SplatSync;
  /** Initial state of the idle TURN toggle. */
  autoRotate?: boolean;
  /** Offer MARK WEAK VIEW for this run (operator pages only; the marked views live on the runner that holds the run). */
  anchors?: { run: string; runnerId: string | null };
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const ctrlRef = useRef<SplatController | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [message, setMessage] = useState<string | null>(null);
  const [flyUi, setFlyUi] = useState<FlyUi>({ fly: false, locked: false, scale: 1 });
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [rotate, setRotate] = useState(autoRotate);
  const [tools, setTools] = useState(false); // phone: controls tucked away until asked for
  const syncRef = useRef(sync);
  syncRef.current = sync;
  const [reduced, setReduced] = useState(false);
  // "poster": the hero image alone; "revealing": the splat is growing over it; "live": poster gone.
  const [phase, setPhase] = useState<"poster" | "revealing" | "live">(poster ? "poster" : "live");
  const [posterMounted, setPosterMounted] = useState(!!poster);
  const posterSrc = poster?.src ?? null;
  const [posterLoaded, setPosterLoaded] = useState(false);
  const posterImg = useRef<HTMLImageElement | null>(null);
  const posterLayer = useRef<HTMLDivElement>(null);
  // The server-rendered <img> can finish loading before hydration, so its load event is missed: check `complete`.
  useEffect(() => {
    setPosterLoaded(posterImg.current?.complete === true && (posterImg.current?.naturalWidth ?? 0) > 0);
  }, [posterSrc, posterMounted]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount || !active) return;
    let disposed = false;
    const prefersReduced = reducedMotion();
    setReduced(prefersReduced);
    setStatus("loading");
    setMessage(null);
    setProgress(null);
    setFlyUi({ fly: false, locked: false, scale: 1 });
    setPhase(posterSrc ? "poster" : "live");
    setPosterMounted(!!posterSrc);
    const urls = splatAssetUrls(splatSrc, window.location.origin);
    (async () => {
      // The engine is a dynamic import so it stays out of the main bundle and the GLB path.
      const [pc, engine, cam, views] = await Promise.all([
        import("playcanvas"),
        import("./splatEngine"),
        getJson(urls.camera),
        getJson(urls.views),
      ]);
      if (disposed) return;
      ctrlRef.current = engine.startSplatEngine(pc, mount, {
        urls,
        camera: parseHeroCamera(cam, { allowOrtho: true }),
        frame: parseSplatFrame(views),
        sizes: parseLodSizes(views),
        poster: !!posterSrc,
        showcasePoster: !prefersReduced && new URLSearchParams(window.location.search).get("reveal") !== "classic"
          ? posterLayer.current ?? undefined : undefined,
        reducedMotion: prefersReduced,
        onFirst: () => !disposed && setStatus("ready"),
        onReveal: (p) => {
          if (disposed) return;
          if (p === "start") setPhase((cur) => (cur === "live" ? cur : "revealing"));
          else {
            setPhase("live");
            setTimeout(() => !disposed && setPosterMounted(false), 700); // after the fade
          }
        },
        onProgress: (p) => !disposed && setProgress(p),
        onError: (m) => {
          if (disposed) return;
          setStatus("error");
          setMessage(m);
        },
        onFlyChange: (ui) => !disposed && setFlyUi(ui),
        onNav: (n) => syncRef.current?.publish(syncRef.current.id, n),
        onNavInit: (n) => syncRef.current?.init?.(n),
      });
    })().catch((err) => {
      if (disposed) return;
      setStatus("error");
      setMessage(err instanceof Error ? err.message : String(err));
    });
    return () => {
      disposed = true;
      ctrlRef.current?.dispose();
      ctrlRef.current = null;
    };
  }, [splatSrc, posterSrc, active]);

  useEffect(() => {
    ctrlRef.current?.setAutoRotate(rotate);
  }, [rotate, status]);

  useEffect(() => {
    if (!sync) return;
    return sync.subscribe(sync.id, (n) => ctrlRef.current?.setNav(n));
  }, [sync]);

  // Blender's walk/fly shortcut, Shift+` over the hovered viewport (same as the GLB viewer).
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let hovered = false;
    const enter = () => (hovered = true);
    const leave = () => (hovered = false);
    const onKey = (e: KeyboardEvent) => {
      if (!hovered || e.code !== "Backquote" || !e.shiftKey || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      ctrlRef.current?.toggleFly();
    };
    root.addEventListener("pointerenter", enter);
    root.addEventListener("pointerleave", leave);
    window.addEventListener("keydown", onKey);
    return () => {
      root.removeEventListener("pointerenter", enter);
      root.removeEventListener("pointerleave", leave);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // Reduced motion crossfades the canvas in over the poster; everyone else sees the canvas from the start
  // (transparent until the splat grows into it).
  const glHidden = !!posterSrc && reduced && phase === "poster";

  return (
    <div className="viewer splat-viewer" ref={rootRef} data-splat-status={status} data-splat-phase={phase} data-anchors={anchors ? "true" : undefined} data-tools={tools ? "open" : undefined}>
      {posterMounted && poster && (
        <div ref={posterLayer} className="splat-poster" data-gone={phase === "live" ? "true" : "false"} aria-hidden="true">
          {poster.lqip && (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="splat-poster-backdrop" src={poster.lqip} alt="" draggable={false} />
          )}
          {poster.lqip && (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="splat-poster-lqip" src={poster.lqip} alt="" draggable={false} />
          )}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={posterImg}
            className="splat-poster-img"
            data-loaded={posterLoaded ? "true" : "false"}
            onLoad={() => setPosterLoaded(true)}
            src={poster.src}
            srcSet={poster.srcSet || undefined}
            sizes="(max-width: 700px) 100vw, 60vw"
            alt={label ? `Render: ${label}` : ""}
            draggable={false}
            decoding="async"
            fetchPriority="high"
          />
        </div>
      )}
      <div className="splat-gl" ref={mountRef} data-hidden={glHidden ? "true" : "false"} />
      <span className="vp-tag">Splat Viewport — {label}</span>
      {status === "ready" && (
        <>
          {flyUi.fly ? (
            <>
              <span className="vp-crosshair" aria-hidden="true" />
              <span className="vp-axis vp-fly-help">
                FLY · mouse look{flyUi.locked ? "" : " (drag)"} · WASD move · E/Q up/down · Shift fast · Alt slow · wheel speed ×
                {flyUi.scale.toFixed(flyUi.scale < 1 ? 2 : 1)} · click/Esc exit
              </span>
            </>
          ) : (
            <span className="vp-axis">drag orbit · right/shift-drag pan · wheel zoom · shift+` fly · two fingers pan/pinch</span>
          )}
          <div className="viewer-controls">
            <ViewerToolsToggle open={tools} onToggle={() => setTools((t) => !t)} />
            <div className="viewer-settings" role="group" aria-label="Splat navigation">
              <button
                type="button"
                className="viewer-setting bl-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  ctrlRef.current?.resetView();
                }}
                title="Return to the hero camera"
              >
                RESET VIEW
              </button>
              <button
                type="button"
                data-keys="true"
                className={flyUi.fly ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
                onClick={(e) => {
                  e.currentTarget.blur(); // Space while flying must not re-click this
                  ctrlRef.current?.toggleFly();
                }}
                aria-pressed={flyUi.fly}
                title="First-person fly (Shift+`): mouse look, WASD move, E/Q up/down, Shift fast, wheel speed, click/Esc exit"
              >
                FLY
              </button>
              {!reduced && (
                <button
                  type="button"
                  className={rotate ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    setRotate((r) => !r);
                  }}
                  aria-pressed={rotate}
                  title="Slowly turn the scene after a few seconds without input; any input stops it"
                >
                  TURN
                </button>
              )}
            </div>
          </div>
        </>
      )}
      {status === "loading" && !posterSrc && <ViewerLoading />}
      {status === "ready" && anchors && (
        <SplatAnchors run={anchors.run} runnerId={anchors.runnerId} getShot={() => ctrlRef.current?.getShot() ?? null} goTo={(n) => ctrlRef.current?.setNav(n)} />
      )}
      {status !== "error" && <SplatLoadProgress progress={progress} resetKey={splatSrc} />}
      {status === "error" && (
        <div className="viewer-msg err" title={message ?? undefined}>
          SPLAT unavailable{message && /webgl/i.test(message) ? " (needs WebGL2)" : ""}
        </div>
      )}
    </div>
  );
}
