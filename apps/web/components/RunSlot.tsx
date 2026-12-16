"use client";
import { mark } from "@/lib/perfMarks";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { imageUrl, posterSrcSet } from "@/lib/imageUrl";
import { layoutFor, sceneSettled, type DefaultView } from "@/lib/autoView";
import { prefetchScene } from "@/lib/progressiveGlb";
import type { SceneSource } from "@/lib/sceneSource";
import type { AutoSlotHandle } from "@/lib/useAutoGroup";
import SceneViewerLazy from "./SceneViewerLazy";
import SplatViewerLazy from "./SplatViewerLazy";
import RenderWindow from "./RenderWindow";
import ViewStrip from "./ViewStrip";
import { renderItems } from "@/lib/renderItems";
import { useWebglOk } from "@/lib/webgl";
import { pickMode, stripActive, viewTiles } from "@/lib/viewStrip";
import type { ViewMode } from "./ViewModeBar";
import TaskKindBadges from "./TaskKindBadges";
import type { TaskFrameInfo } from "./TaskFrameOverlay";

export type SlotArtifacts = {
  /** GLB URL (`/api/scene/<run>`) or null when the run predates capture. */
  glbSrc: string | null;
  /** Legacy baked-material GLB, offered as BAKED (legacy); raw `glbSrc` is canonical and the default. */
  previewGlbSrc?: string | null;
  /** Which GLB the viewer opens on; absent = RAW (lib/sceneSource preferredSceneSource). */
  preferredSource?: SceneSource;
  /** Hero render URL or null. */
  renderUrl: string | null;
  /** All render frame URLs (index 0 = hero) for the render-slot cycler. */
  frames: string[];
  /** Animation video URL, or null for still runs. Present ⇒ default 2D view. */
  videoSrc: string | null;
  /**
   * Orbit turntable video URL, or null. Distinct from videoSrc (authored
   * animation): it cycles in the Render Window (after the hero still) and also
   * renders as a picture-in-picture panel over the 3D viewport. Required — every SlotArtifacts constructor
   * sets it (null when the run has no orbit).
   */
  orbitVideoSrc: string | null;
  /** renders/camera.json URL (exact hero camera) for the 3D viewer, when present. */
  heroCameraSrc?: string | null;
  /** Splat base URL (`/api/splat/<run>` or the blind token twin) when the run has a streamed LOD. */
  splatSrc?: string | null;
  /** The splat is finished with ok quality: AUTO may open on it (see lib/autoView autoUsesSplat). */
  splatAuto?: boolean;
  /** A run page watches this route base for a splat that lands later and then offers SPLAT (never auto-switches). */
  splatWatchSrc?: string | null;
  /** Inline ~200 B WebP data: URI of the hero render: the SPLAT view's poster paints with the HTML. */
  posterLqip?: string | null;
  /** Viewer overlay label (task id on /vote to stay blind; contestant elsewhere). */
  label: string;
  /** Hero-render camera provenance (drives the caption). Anonymous phrasing. */
  cameraSource: "model" | "auto" | null;
};

/**
 * One slot as a vertical stack: the Render Window (hero.png or NO CAPTURE)
 * above an independently loading 3D Viewport (three.js GLB or a placeholder).
 * The view mode hides one window via `hidden` (kept mounted, so toggling never
 * reloads the GLB). The two windows are otherwise independent — the one exception
 * is the orbit video, which is composited as a picture-in-picture panel over the
 * 3D viewport (in addition to cycling in the Render Window above).
 */
export default function RunSlot({
  mode,
  title,
  artifacts,
  compact = false,
  banner,
  strip,
  marked = false,
  selected = false,
  viewKey,
  task,
  defaultView = "3d",
  autoSplat = false,
  autoVideo = false,
  splatViewport = false,
  onOfferSplat,
  auto,
  pending = false,
  warmWeb = false,
  markWeak,
  viewStrip,
  blind = false,
}: {
  mode: ViewMode;
  title: string;
  artifacts: SlotArtifacts;
  compact?: boolean;
  /** Optional reveal banner rendered at the top of the slot (vote reveal). */
  banner?: ReactNode;
  /** Optional strip above the slot's windows (the vote's "Scene before animation"): it must be seen without scrolling past a tall video. */
  strip?: ReactNode;
  /** Marks this slot as the user's pick (orange outline). */
  marked?: boolean;
  /** Pre-submit selection: the whole panel + both window frames go accent. */
  selected?: boolean;
  /** Stable key (contestant slug) making this slot's live view readable by the
   *  clip exporter. Only compare passes it; the booth has nothing to export. */
  viewKey?: string;
  /** Task type tags + references, embedded in the Render Window frame. */
  task?: TaskFrameInfo;
  /** The task's default view; AUTO resolves to it (same task for every slot, so blind-safe). */
  defaultView?: DefaultView;
  /**
   * AUTO resolves to the SPLAT view (the task's deliverable is a Blender scene and every slot on the page has a ready
   * splat). Decided by the page, not per slot, so both sides of a blind pair always show the same kind of view.
   */
  autoSplat?: boolean;
  /**
   * AUTO resolves to the animation VIDEO: the 2D window on its VIDEO item (lib/autoView autoUsesVideo). Decided by the page
   * like autoSplat, and it wins over it; this slot still needs its own video to honour it.
   */
  autoVideo?: boolean;
  /**
   * The 3D viewport of BOTH / 3D ONLY shows this slot's splat even when it still has a GLB. The vote booth sets it when
   * the pair's medium is the splat (autoUsesSplat), so one side never shows a GLB while the other shows its splat.
   */
  splatViewport?: boolean;
  /** The splat finished while this page was open: offer SPLAT as a button over the viewport (never switch by itself). */
  onOfferSplat?: () => void;
  /** AUTO-mode gate shared with the other slots of the page (see useAutoGroup). Absent ⇒ no hold. */
  auto?: AutoSlotHandle;
  /** The page has not yet read the saved/URL view mode: hold off mounting the 3D viewer. */
  pending?: boolean;
  /** Intent signal (hover/focus on the 3D or BOTH buttons): also warm the web-variant GLB. Never the raw one. */
  warmWeb?: boolean;
  /** Operator pages (Eval Lab run detail): offer MARK WEAK VIEW in the splat viewport for this run. */
  markWeak?: { run: string; runnerId: string | null };
  /**
   * Run detail: a strip under both windows is where the view is chosen (video, hero, orbit, 3D, SPLAT). It replaces the Render
   * Window's own thumbnails and drops the four automatic turntable stills; `onPick` asks the page to change its view choice.
   */
  viewStrip?: { onPick: (m: ViewMode) => void; onIntent?: () => void };
  /** Blind vote before the reveal: names authored by the model under test (texture, material, image) must not show. */
  blind?: boolean;
}) {
  const [itemIndex, setItemIndex] = useState(0);
  // BOTH + the view strip: the SPLAT tile swaps the viewport to the splat in place (a GLB run's viewport defaults to its GLB).
  const [bothSplat, setBothSplat] = useState(false);
  const [loadedSource, setLoadedSource] = useState<string | null>(null);
  const isAuto = mode === "auto";
  // No WebGL: every view is the 2D one, whatever was chosen.
  const gl = useWebglOk();
  // AUTO shows the task's default view. A run with no GLB can only show its 2D render.
  const layout = !gl ? "2d" : isAuto && autoVideo && artifacts.videoSrc ? "2d" : isAuto && autoSplat && artifacts.splatSrc ? "splat" : isAuto && !artifacts.glbSrc ? "2d" : layoutFor(mode, defaultView, !!artifacts.splatSrc);
  const poster = artifacts.frames[0] ? { ...posterSrcSet(artifacts.frames[0])!, lqip: artifacts.posterLqip ?? null } : null;
  // SPLAT unmounts the GLB viewer (its renderer frees the GPU for the splat engine); 2D keeps an opened one hidden.
  const showViewer = gl && !pending && layout !== "splat" && (layout !== "2d" || loadedSource === artifacts.glbSrc);
  useEffect(() => {
    mark("sl:hydrated");
  }, []);
  useEffect(() => {
    if (!pending && layout === "splat") setLoadedSource(null);
    else if (!pending && layout !== "2d") setLoadedSource(artifacts.glbSrc);
  }, [pending, layout, artifacts.glbSrc]);
  // AUTO on a 2D-default task: stay on the hero but warm the HTTP cache so a switch to 3D is instant.
  useEffect(() => {
    // Not when AUTO resolved to the video: the 3D scene is then an explicit choice nobody has made.
    if (gl && !pending && isAuto && !(autoVideo && artifacts.videoSrc) && layout === "2d" && artifacts.glbSrc) return prefetchScene(artifacts.glbSrc, warmWeb ? ["proxy", "web"] : ["proxy"]);
  }, [gl, pending, isAuto, autoVideo, artifacts.videoSrc, layout, artifacts.glbSrc, warmWeb]);
  // AUTO on a 3D-default task: the hero sits over the live canvas until the FULL scene is ready.
  const heroSrc = artifacts.frames[0] ?? null;
  const overlayWanted = isAuto && layout === "3d" && !!artifacts.glbSrc && !!auto;
  const onReadyChange = auto?.onReadyChange;
  // Settled = this pane will not change any more (full scene, proxy-only after a failed full load, or an
  // outright load error). A run with no GLB has nothing to wait for. `failed` keeps this pane's own hero
  // up: an errored viewer has no 3D to fade to, yet it must not hold the rest of the group.
  const [settled, setSettled] = useState(false);
  const [failed, setFailed] = useState(false);
  const onStageChange = useCallback((stage: string, status: string) => {
    setSettled(sceneSettled(stage, status));
    setFailed(status === "error");
  }, []);
  const viewportSplat = !!artifacts.splatSrc && (layout === "splat" || (layout !== "2d" && (!artifacts.glbSrc || splatViewport || (!!viewStrip && layout === "both" && bothSplat))));
  const reportReady = !gl || !artifacts.glbSrc || viewportSplat || settled;
  // Re-send whenever the handle changes too: the group may have been reset or reshuffled (compare lineup
  // change) while this pane's viewer, already settled, has nothing new to say.
  useEffect(() => {
    if (isAuto) onReadyChange?.(reportReady);
  }, [isAuto, reportReady, onReadyChange]);
  const [overlayGone, setOverlayGone] = useState(false);
  // Once released the hero stays gone: a later stage regression (source toggle reloading the scene) must
  // not bring it back. An errored pane never releases, so its hero stays as the only thing to show.
  const [wentOut, setWentOut] = useState(false);
  useEffect(() => {
    if (overlayWanted && auto?.gate === "release" && !failed) setWentOut(true);
  }, [overlayWanted, auto?.gate, failed]);
  const released = !auto || wentOut;
  useEffect(() => {
    if (!overlayWanted || !released || overlayGone) return;
    const t = setTimeout(() => setOverlayGone(true), 600); // fade is <=450ms; reduced motion is an instant cut
    return () => clearTimeout(t);
  }, [overlayWanted, released, overlayGone]);
  const showOverlay = overlayWanted && !overlayGone;
  const splatSrc = artifacts.splatSrc;
  const heroState = released ? "out" : auto?.gate === "cancelled" ? "held" : "wait";
  const { glbSrc, previewGlbSrc, frames, videoSrc, orbitVideoSrc, label, cameraSource } = artifacts;
  // A run with no GLB (every scene task: its GLB is not exported, outputs.outputs_for) has no GLB viewer, so the 3D
  // viewport of BOTH / 3D ONLY shows its splat; the GLB-only modes (SCENE / PREVIEW LIGHTS / SOLID) never mount.
  // Height is mode-driven: both → each window shorter; 3d/2d-only → the single
  // visible window fills more of the page. `compact` is for the landing browser.
  const stripItems = viewStrip ? renderItems(frames, videoSrc, orbitVideoSrc, { turns: false }) : [];
  const stripOn = stripActive(layout, viewportSplat);
  const stripTiles = viewStrip ? viewTiles({ hasGlb: !!glbSrc, hasSplat: !!splatSrc, splatOffered: !!onOfferSplat, splatPending: !!artifacts.splatWatchSrc }) : [];
  const sizeClass = `${layout === "both" ? "rs-both" : "rs-single"}${compact ? " rs-compact" : ""}${viewStrip ? " rs-strip" : ""}`;

  return (
    <div className={`run-slot ${sizeClass}${marked ? " picked" : ""}${selected ? " selected" : ""}`}>
      {banner}
      {strip}
      {/* Not mounted under SPLAT: even hidden, its <img> would download a second copy of the hero beside the poster. */}
      {layout !== "splat" && (
        <RenderWindow
          frames={frames} video={videoSrc} orbit={orbitVideoSrc} cameraSource={cameraSource} hidden={layout === "3d"} task={task}
          {...(viewStrip ? { index: Math.min(itemIndex, Math.max(0, stripItems.length - 1)), onIndexChange: setItemIndex, turns: false, thumbs: false } : {})}
        />
      )}
      {!gl && <div className="render-cap">3D is off: this browser could not start WebGL, so you see the renders.</div>}
      <div className="rw" hidden={layout === "2d"}>
        <div className="rw-title">
          {viewportSplat ? "Splat" : "3D"} Viewport — {title}
          {/* 3D-only hides the Render Window, so the task type moves into this title bar. */}
          {(layout === "3d" || layout === "splat") && task && <TaskKindBadges kinds={task.kinds} />}
          <span className="x">User Persp</span>
        </div>
        {viewportSplat && splatSrc ? (
          <div className="auto-stage">
            <SplatViewerLazy splatSrc={splatSrc} poster={poster} label={label} active={!pending} anchors={markWeak} />
          </div>
        ) : glbSrc && showViewer ? (
          <div className="auto-stage">
            <SceneViewerLazy src={glbSrc} previewSrc={previewGlbSrc} initialSource={artifacts.preferredSource} label={label} orbitSrc={orbitVideoSrc} heroCameraSrc={artifacts.heroCameraSrc} viewKey={viewKey} onStageChange={onStageChange} heroHeld={showOverlay && !released} onHeroInteract={auto?.onInteract} blindLabels={blind} />
            {showOverlay &&
              (heroSrc ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  className={`auto-hero${released ? " out" : ""}`}
                  src={imageUrl(heroSrc, 960)}
                  alt={`Hero render — ${title}`}
                  data-auto-hero={heroState}
                  draggable={false}
                  onPointerDown={auto?.onInteract}
                  onWheel={auto?.onInteract}
                  onTouchStart={auto?.onInteract}
                />
              ) : (
                // No hero render to show: a neutral cover keeps this pane from showing its loading viewer
                // while another pane already shows a hero (and from "arriving" first on /vote).
                <div
                  className={`auto-hero auto-hero-blank${released ? " out" : ""}`}
                  data-auto-hero={heroState}
                  onPointerDown={auto?.onInteract}
                  onWheel={auto?.onInteract}
                  onTouchStart={auto?.onInteract}
                />
              ))}
            {onOfferSplat && (
              <button className="bl-btn auto-ready splat-ready" onClick={onOfferSplat} title="The splat for this run has finished">
                SPLAT READY
              </button>
            )}
            {showOverlay && auto?.canReveal && (
              <button className="bl-btn auto-ready" onClick={auto.onReveal} title="Full 3D scene is ready">
                3D READY
              </button>
            )}
          </div>
        ) : !glbSrc ? (
          <div className="viewer">
            <span className="vp-tag">3D Viewport — {label}</span>
            <div className="viewer-msg">{videoSrc ? "no 3D scene for this run — it is judged on its video, in the Render Window" : <>no GLB for this run — scene tasks are judged on the splat{artifacts.splatWatchSrc ? ", which is still being made" : " (none yet)"}; 2D renders only</>}</div>
          </div>
        ) : null}
        {/* Under the view strip every window ends in a caption line, so the strip keeps its place whichever view is shown. */}
        {viewStrip && <div className="render-cap">{viewportSplat ? "Gaussian splat of the finished scene" : "exported 3D scene (GLB)"}</div>}
      </div>
      {viewStrip && (
        <ViewStrip
          items={stripItems}
          index={Math.min(itemIndex, Math.max(0, stripItems.length - 1))}
          poster={frames[0]}
          active={stripOn}
          tiles={stripTiles}
          onIntent={viewStrip.onIntent}
          onItem={(i) => {
            setItemIndex(i);
            const next = pickMode("item", layout, viewportSplat);
            if (next) viewStrip.onPick(next);
          }}
          onTile={(kind) => {
            if (kind === "splat" && !splatSrc) return onOfferSplat?.();
            if (layout === "both") {
              // BOTH stays BOTH: the clicked medium takes the viewport beside the Render Window.
              if (kind === "splat") return setBothSplat(true);
              if (glbSrc) return setBothSplat(false);
            }
            const next = pickMode(kind, layout, viewportSplat);
            if (next) {
              setBothSplat(false);
              viewStrip.onPick(next);
            }
          }}
        />
      )}
    </div>
  );
}
