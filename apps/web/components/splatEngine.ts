// User intent: boot the PlayCanvas splat renderer exactly as the viewer-selection doc's "pc-parity-v1" profile
// specifies (WebGL2 pinned, streamed SOG LOD, lodUnderfillLimit 3, patched Jacobian clamp), draw the Blender sky
// behind it, open at the hero camera (orthographic heroes included) over the run's poster image, MATERIALISE the splat
// over that poster as soon as the first level is drawn, report real load progress, and then let the user move freely
// (orbit, pan, zoom, fly; RESET VIEW returns to the hero; a still scene slowly turns). Only ever loaded through a
// dynamic import() of "playcanvas" so the engine never enters the main bundle.
import type * as PC from "playcanvas";
import { SHOWCASE_MS, showcaseFrame, detailWave } from "@/lib/showcaseReveal";
import { fitFovToViewport, fitOrthoHalfHeight, orthoEquivalentFov, type HeroCamera } from "@/lib/heroCamera";
import { isFlyKey, scaleSpeed } from "@/lib/flyNav";
import { IDLE_ROTATE_DEG_PER_S, shouldAutoRotate } from "@/lib/splatIdle";
import { computeProgress, parseLodMeta, tally, type LodMetaInfo, type LodSizes, type LoadProgress } from "@/lib/splatLoad";
import {
  autoOrbitStep, flyLookBy, flyStep, heroNav, orbitBy, panBy, zoomBy, ZOOM_PER_WHEEL, type NavState,
} from "@/lib/splatNav";
import {
  CROSSFADE_MS, createRevealClock, glowUniforms, pickRevealMode, REVEAL_GLOW, REVEAL_GLSL, revealExtent, revealGlowEnabled, revealRadius,
  revealSoftness, type RevealMode,
} from "@/lib/splatReveal";
import type { CameraShot } from "@/lib/splatAnchors";
import { heroPivotDistance, projectionOffsetFor, SKY_YAW_DEG, yUpToZUp, type SplatFrame, type V3 } from "@/lib/splatView";

export type FlyUi = { fly: boolean; locked: boolean; scale: number };

export type SplatEngineOptions = {
  /** `lodBase`: absolute URL of the lod/ directory with a trailing slash; `sky`: candidates, best (WebP) first. */
  urls: { lodMeta: string; lodBase: string; sky: string[] };
  /** camera.json of the splat route (an orthographic hero allowed); null falls back to a stand-in camera. */
  camera: HeroCamera | null;
  frame: SplatFrame;
  /** File sizes of the LOD tree from views.json (loading indicator denominators), when the server sent them. */
  sizes: LodSizes | null;
  /** A poster image sits under the canvas: clear transparent and reveal over it. */
  poster: boolean;
  /** Poster to fade during the showcase wave. Omitted by the classic and reduced-motion paths. */
  showcasePoster?: HTMLElement;
  reducedMotion: boolean;
  /** The first level is drawn: the view is usable from here on. */
  onFirst: () => void;
  /** The reveal over the poster started / finished (the page fades the poster out on "done"). */
  onReveal: (phase: "start" | "done", mode: RevealMode) => void;
  /** Real loader counters, throttled. */
  onProgress: (p: LoadProgress) => void;
  onError: (message: string) => void;
  /** Fly mode / pointer-lock / speed changes, for the HUD. */
  onFlyChange?: (ui: FlyUi) => void;
  /** Every user move (orbit, pan, zoom, fly, reset), for viewers that mirror each other's camera. */
  onNav?: (nav: NavState) => void;
  /** The start camera, once, before any input (so a host can remember a view nobody has moved yet). */
  onNavInit?: (nav: NavState) => void;
};

export type SplatController = {
  /** Safe at any point of the async boot. */
  dispose: () => void;
  /** Back to the hero camera (and its lens shift). */
  resetView: () => void;
  toggleFly: () => void;
  /** The idle auto-rotate toggle (on by default). */
  setAutoRotate: (on: boolean) => void;
  /** Take a camera another viewer published; does not echo through onNav. */
  setNav: (nav: NavState) => void;
  /** The camera as it is now (Y-up world, fov and aspect of the viewport), or null before the first frame. */
  getShot: () => CameraShot | null;
};

type GsplatCompExt = {
  setWorkBufferModifier?: (m: { glsl: string }) => void;
  setParameter: (name: string, value: number | Float32Array) => void;
  workBufferUpdate: number;
};

const NEAR = 0.01;
const FAR = 5000;

/** Hero camera, or a synthetic one framing the trained region when camera.json is missing. */
function fallbackCamera(frame: SplatFrame): HeroCamera {
  const c: V3 = frame.center ?? frame.heroTarget ?? [0, 0, 0];
  const r = frame.radius ?? 3;
  return {
    source: "fallback", position: [c[0], c[1] + r * 0.3, c[2] + r * 2], quaternion: [0, 0, 0, 1],
    fovY: 50, aspect: 1, near: NEAR, far: FAR, shiftX: 0, shiftY: 0, sensorFit: "AUTO",
  };
}

/** Chrome occasionally reports a huge movement spike right after pointer lock. */
const clampDelta = (v: number) => Math.max(-150, Math.min(150, v));

export function startSplatEngine(pc: typeof PC, mount: HTMLElement, o: SplatEngineOptions): SplatController {
  let disposed = false;
  const cleanups: Array<() => void> = [];
  let reset: () => void = () => {};
  let toggleFly: () => void = () => {};
  let setRotate: (on: boolean) => void = () => {};
  let takeNav: (nav: NavState) => void = () => {};
  let readShot: () => CameraShot | null = () => null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const fn of cleanups.reverse()) {
      try {
        fn();
      } catch {
        /* teardown must not throw */
      }
    }
  };

  const run = async () => {
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none;outline:none";
    mount.appendChild(canvas);
    cleanups.push(() => canvas.remove());

    // WebGL2 only: the Jacobian-clamp patch covers the GLSL chunk, not the WGSL one (selection doc, "The patch").
    const device = await pc.createGraphicsDevice(canvas, { deviceTypes: [pc.DEVICETYPE_WEBGL2], antialias: false, alpha: o.poster });
    if (disposed) return;
    device.maxPixelRatio = Math.min(window.devicePixelRatio || 1, 2);

    const opts = new pc.AppOptions();
    opts.graphicsDevice = device;
    opts.componentSystems = [pc.CameraComponentSystem, pc.GSplatComponentSystem];
    opts.resourceHandlers = [pc.TextureHandler, pc.GSplatHandler]; // SOG planes decode as textures
    const app = new pc.AppBase(canvas);
    app.init(opts);
    app.setCanvasFillMode(pc.FILLMODE_NONE);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);
    cleanups.push(() => app.destroy());

    // pc-parity-v1: render as Brush trained (no AA, z-depth sort, finest level wherever it is resident).
    const g = app.scene.gsplat;
    g.dataFormat = pc.GSPLATDATA_LARGE;
    g.minPixelSize = 0;
    g.minContribution = 0;
    g.antiAlias = false;
    g.radialSorting = false;
    g.alphaClipForward = 1 / 255;
    g.colorUpdateAngle = 0;
    g.splatBudget = 0; // desktop: no budget. Phone budgets are unmeasured (selection doc, Risks).
    g.lodUnderfillLimit = 3; // draw coarser resident levels while the right one streams in
    // The sky is infinitely far: it follows the camera's orientation only, never its position, so flying around
    // can never reach its edges (the engine's skybox shader drops the view translation for this sky type).
    app.scene.sky.type = pc.SKYTYPE_INFINITE;

    const hero = o.camera ?? fallbackCamera(o.frame);
    const ortho = hero.orthoHalfHeight !== undefined;
    const heroDist = heroPivotDistance(hero, o.frame);
    const heroState = () => heroNav(hero.position, hero.quaternion, heroDist);
    let nav: NavState = heroState();
    let moved = false; // false until the first interaction: the hero pose keeps its lens shift

    // ---- reveal over the poster + idle auto-rotate state, shared by the input handlers below ----
    const clock = createRevealClock(o.showcasePoster ? SHOWCASE_MS : undefined);
    const poster = o.showcasePoster;
    const backdrop = poster?.parentElement;
    if (poster) cleanups.push(() => {
      backdrop?.style.removeProperty("background-color");
      poster.style.removeProperty("transition");
      poster.style.removeProperty("opacity");
    });
    let skipPending = false; // the user grabbed the camera before the first level: the reveal runs only its short tail
    let interrupted = false;
    let revealed = false; // the reveal over the poster has finished (no poster: the moment the first level is drawn)
    let previewAt: number | null = null;
    let rotateOn = true;
    let lastInput = performance.now();
    /** Any user input restarts the idle timer; input on the canvas also fast-forwards a reveal in progress. */
    const noteInput = (onCanvas = true) => {
      const now = performance.now();
      lastInput = now;
      if (!onCanvas) return;
      interrupted = true;
      if (revealed) return;
      if (clock.started()) clock.skip(now);
      else skipPending = true;
    };
    const idleKeys = () => noteInput(false);
    window.addEventListener("keydown", idleKeys, true);
    cleanups.push(() => window.removeEventListener("keydown", idleKeys, true));

    // Entities must be given their app: new pc.Entity(name) binds to whichever app ticked last, so with two viewers
    // on one page (the vote booth) a splat could attach to the other side's engine.
    const DARK = new pc.Color(0.04, 0.04, 0.05, 1);
    const camE = new pc.Entity("splat-camera", app);
    camE.addComponent("camera", {
      clearColor: o.poster ? new pc.Color(0, 0, 0, 0) : DARK, // transparent: the poster shows through until the reveal ends
      nearClip: NEAR,
      farClip: FAR,
      toneMapping: pc.TONEMAP_NONE,
      gammaCorrection: pc.GAMMA_SRGB,
    });
    app.root.addChild(camE);
    const cam = camE.camera!;
    cam.horizontalFov = false;

    const applyPose = () => {
      camE.setPosition(nav.pos.x, nav.pos.y, nav.pos.z);
      camE.setRotation(new pc.Quat(nav.quat.x, nav.quat.y, nav.quat.z, nav.quat.w));
    };
    let sized = "";
    const fit = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      if (w === 0 || h === 0) return;
      const resized = sized !== `${w}x${h}`;
      if (resized) app.resizeCanvas(w, h);
      if (ortho && !moved) {
        // An orthographic hero opens orthographic so it lines up with its poster; the first move turns it perspective.
        cam.projection = pc.PROJECTION_ORTHOGRAPHIC;
        cam.orthoHeight = fitOrthoHalfHeight(hero, w / h);
      } else {
        cam.projection = pc.PROJECTION_PERSPECTIVE;
        // Same visible height at the pivot as the ortho hero, so the switch does not change the framing there.
        cam.fov = ortho ? orthoEquivalentFov(fitOrthoHalfHeight(hero, w / h), heroDist) : fitFovToViewport(hero, w / h);
      }
      // Blender lens shift stays live until the user moves, as in GLB mode.
      const off = moved ? { x: 0, y: 0 } : projectionOffsetFor(hero, w, h);
      cam.projectionOffset = new pc.Vec2(off.x, off.y);
      // Resizing empties the canvas and the next frame comes only after the browser has painted: draw now, or it blinks.
      if (resized && sized) app.render();
      sized = `${w}x${h}`;
    };
    applyPose();
    fit();
    o.onNavInit?.(nav);
    const ro = new ResizeObserver(fit);
    ro.observe(mount);
    cleanups.push(() => ro.disconnect());

    const touched = () => {
      if (moved) return;
      moved = true;
      fit(); // drops the lens shift
    };
    const set = (next: NavState) => {
      noteInput();
      touched();
      nav = next;
      applyPose();
      o.onNav?.(nav);
    };
    reset = () => {
      noteInput();
      if (fly) exitFly();
      nav = heroState();
      moved = false;
      fit();
      applyPose();
      o.onNav?.(nav);
    };
    takeNav = (next: NavState) => {
      noteInput();
      touched();
      nav = next;
      applyPose();
    };
    readShot = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      if (!(w > 0 && h > 0)) return null;
      const fovY = cam.projection === pc.PROJECTION_ORTHOGRAPHIC ? orthoEquivalentFov(cam.orthoHeight, nav.dist) : cam.fov;
      return { pos: [nav.pos.x, nav.pos.y, nav.pos.z], quat: [nav.quat.x, nav.quat.y, nav.quat.z, nav.quat.w], dist: nav.dist, fovY, aspect: w / h };
    };

    // ---- fly (flyNav: Blender walk-mode keys, pointer-lock mouse look with a drag fallback) ----
    let fly = false;
    let locked = false;
    let flyDrag = false;
    let flyScale = 1;
    const keys = new Set<string>();
    let flyCleanup: (() => void) | null = null;
    const emit = () => o.onFlyChange?.({ fly, locked, scale: flyScale });

    function exitFly() {
      if (!fly) return;
      fly = false;
      const wasLocked = locked;
      locked = false; // before exitPointerLock, so its change event is a no-op
      flyDrag = false;
      keys.clear();
      if (wasLocked && document.pointerLockElement === canvas) document.exitPointerLock();
      flyCleanup?.();
      flyCleanup = null;
      emit();
    }
    function enterFly() {
      if (fly || disposed) return;
      fly = true;
      noteInput();
      touched();
      keys.clear();
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.code === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          exitFly();
          return;
        }
        if (e.ctrlKey || e.metaKey || !isFlyKey(e.code)) return;
        e.preventDefault();
        e.stopImmediatePropagation(); // vote-booth shortcuts (S, Space) must not fire while walking
        keys.add(e.code);
      };
      const onKeyUp = (e: KeyboardEvent) => {
        if (!isFlyKey(e.code)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        keys.delete(e.code);
      };
      const onBlur = () => keys.clear();
      const onLockChange = () => {
        if (document.pointerLockElement === canvas) {
          locked = true;
          emit();
        } else if (locked) exitFly(); // Esc released the lock
      };
      const onMove = (e: MouseEvent) => {
        if (!locked && !flyDrag) return;
        set(flyLookBy(nav, clampDelta(e.movementX), clampDelta(e.movementY)));
      };
      const onDown = (e: MouseEvent) => {
        if (locked) {
          e.preventDefault();
          exitFly(); // Blender walk mode: a click confirms the view and leaves
        } else if (e.button === 0 && e.target === canvas) flyDrag = true;
      };
      const onUp = () => {
        flyDrag = false;
      };
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        flyScale = scaleSpeed(flyScale, e.deltaY);
        emit();
      };
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("keyup", onKeyUp, true);
      window.addEventListener("blur", onBlur);
      document.addEventListener("pointerlockchange", onLockChange);
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mousedown", onDown);
      window.addEventListener("mouseup", onUp);
      canvas.addEventListener("wheel", onWheel, { passive: false });
      flyCleanup = () => {
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("keyup", onKeyUp, true);
        window.removeEventListener("blur", onBlur);
        document.removeEventListener("pointerlockchange", onLockChange);
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mousedown", onDown);
        window.removeEventListener("mouseup", onUp);
        canvas.removeEventListener("wheel", onWheel);
      };
      emit();
      try {
        const p = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
        p?.catch?.(() => {}); // refused: drag-to-look fallback
      } catch {
        /* unsupported: drag-to-look fallback */
      }
    }
    toggleFly = () => (fly ? exitFly() : enterFly());
    cleanups.push(() => exitFly());
    app.on("update", (dt: number) => {
      if (fly && keys.size > 0) {
        const next = flyStep(nav, keys, Math.min(dt, 0.1), heroDist, flyScale);
        if (next !== nav) set(next);
      }
      // Idle auto-rotate: about the pivot, without touched() so an orthographic hero keeps its projection and lens
      // shift (only a user move turns it perspective).
      const now = performance.now();
      const ctx = { enabled: rotateOn, revealed: revealed && previewAt === null, fly, tabHidden: document.hidden, reducedMotion: o.reducedMotion };
      if (shouldAutoRotate(ctx, lastInput, now)) {
        nav = autoOrbitStep(nav, Math.min(dt, 0.1), IDLE_ROTATE_DEG_PER_S);
        applyPose();
      }
    });
    setRotate = (on: boolean) => {
      rotateOn = on;
      lastInput = performance.now(); // turning it on waits for a quiet spell like everything else
    };

    // ---- orbit / pan / zoom (OrbitControls feel): left drag orbits, right / middle / shift+left pans, wheel zooms;
    // touch: one finger orbits, two fingers pan and pinch-zoom. No limits. ----
    type Ptr = { x: number; y: number; pan: boolean };
    const pointers = new Map<number, Ptr>();
    const centroid = () => {
      const [a, b] = [...pointers.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, gap: Math.hypot(a.x - b.x, a.y - b.y) };
    };
    let pair: { x: number; y: number; gap: number } | null = null;
    const onDown = (e: PointerEvent) => {
      noteInput();
      if (fly) return;
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button === 1 || e.button === 2 || e.shiftKey });
      pair = pointers.size === 2 ? centroid() : null;
    };
    const onMove = (e: PointerEvent) => {
      const p = pointers.get(e.pointerId);
      if (!p || fly) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      const h = mount.clientHeight;
      if (pointers.size === 1) {
        set(p.pan ? panBy(nav, dx, dy, cam.fov, h) : orbitBy(nav, dx, dy));
      } else if (pointers.size === 2 && pair) {
        const now = centroid();
        let next = panBy(nav, now.x - pair.x, now.y - pair.y, cam.fov, h);
        if (pair.gap > 0 && now.gap > 0) next = zoomBy(next, pair.gap / now.gap, heroDist);
        pair = now;
        set(next);
      }
    };
    const onUp = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      pair = pointers.size === 2 ? centroid() : null;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      noteInput();
      if (fly) return; // the fly handler owns the wheel (speed)
      set(zoomBy(nav, Math.exp(e.deltaY * ZOOM_PER_WHEEL), heroDist));
    };
    const noMenu = (e: Event) => e.preventDefault(); // right-drag pans
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", noMenu);
    cleanups.push(() => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", noMenu);
    });

    // ---- sky: the Blender world rendered alone, drawn behind the splat (never trained into it). Optional. ----
    // With a poster the sky is held back until the reveal wave has passed, so the wave is not hidden behind it.
    let skyCube: PC.Texture | null = null;
    let skySettled = false;
    // Tentative until the first level is drawn (startReveal confirms it with the component in hand).
    let mode: RevealMode = pickRevealMode({ hasPoster: o.poster, reducedMotion: o.reducedMotion, canModify: true });
    let skyAllowed = mode !== "materialise";
    const showSky = () => {
      if (!skyCube || disposed) return;
      app.scene.skybox = skyCube;
      app.scene.skyboxRotation = new pc.Quat().setFromEulerAngles(0, SKY_YAW_DEG, 0);
    };
    void loadSky(pc, device, o.urls.sky, cleanups, () => disposed).then((cube) => {
      skySettled = true;
      skyCube = cube;
      if (cube && skyAllowed) showSky();
    });

    // ---- load progress from the loader's own counters: finished request bytes per LOD directory ----
    let meta: LodMetaInfo | null = null;
    const received: Record<string, number> = {};
    let firstReady = false;
    let fullReady = false;
    let progressTimer: ReturnType<typeof setTimeout> | null = null;
    const emitProgress = () => {
      progressTimer = null;
      if (!disposed) o.onProgress(computeProgress({ received, sizes: o.sizes, meta, firstReady, full: fullReady }));
    };
    const scheduleProgress = () => {
      if (!progressTimer) progressTimer = setTimeout(emitProgress, 120);
    };
    cleanups.push(() => progressTimer && clearTimeout(progressTimer));
    const counted = new Set<string>();
    try {
      const po = new PerformanceObserver((list) => {
        let changed = false;
        for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
          if (counted.has(entry.name)) continue; // the same URL fetched twice (lod-meta.json) is one file of the tree
          if (tally(received, entry.name, o.urls.lodBase, entry.encodedBodySize || entry.transferSize || 0)) {
            counted.add(entry.name);
            changed = true;
          }
        }
        if (changed) scheduleProgress();
      });
      po.observe({ type: "resource" });
      cleanups.push(() => po.disconnect());
    } catch {
      /* no resource timing: the bars still move on the loader's first / full events */
    }
    void fetch(o.urls.lodMeta)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        meta = parseLodMeta(j);
        scheduleProgress();
      })
      .catch(() => {});
    emitProgress();

    // ---- the reveal ----
    let splat: GsplatCompExt | null = null;
    const origin: V3 = (() => {
      const p: V3 = o.frame.heroTarget ?? o.frame.center ?? [0, 0, 0];
      return o.frame.lodUp === "z" ? yUpToZUp(p) : p; // the shader sees the tree's own (local) coordinates
    })();
    const extent = revealExtent(heroDist, o.frame.radius, o.frame.subjectMethod === null);
    let waveOn = false;
    let tailFrames = 0;
    let finalAt: number | null = null;
    let lodFailed = false;
    const stopWaves = () => {
      // Start the idle delay after the full-quality sweep, even on a slow connection.
      if (previewAt !== null) lastInput = performance.now();
      previewAt = null;
      delete mount.dataset.sweep;
      setGlow(0, 1, 1);
      splat?.setParameter("uSweepR", -1);
      // Draw once with the true colours before returning to automatic updates.
      requestAnimationFrame(() => {
        if (!disposed && splat) splat.workBufferUpdate = pc.WORKBUFFER_UPDATE_AUTO;
      });
    };
    cleanups.push(() => { delete mount.dataset.sweep; });
    const finishReveal = () => {
      if (revealed || disposed) return;
      revealed = true;
      lastInput = performance.now(); // the idle timer starts when the scene is fully shown
      if (o.poster) cam.clearColor = DARK;
      o.onReveal("done", mode);
    };
    const glowOn = (() => {
      try {
        return revealGlowEnabled(window.location.search, window.localStorage.getItem("bench.revealGlow"));
      } catch {
        return true;
      }
    })();
    const setGlow = (amount: number, width: number, trail: number) => {
      splat?.setParameter("uGlow", amount);
      splat?.setParameter("uGlowW", width);
      splat?.setParameter("uGlowT", trail);
    };
    const endWave = () => {
      setGlow(0, 1, 1); // the true colours, exactly
      splat?.setParameter("uRevealR", 1e9);
      splat?.setParameter("uRevealSoft", 1);
      skyAllowed = true;
      showSky();
      if (poster && glowOn && !interrupted && !lodFailed) previewAt = performance.now();
      else stopWaves();
      tailFrames = 2; // two frames with the sky drawn, then the poster may go
    };
    const startReveal = () => {
      mode = pickRevealMode({ hasPoster: o.poster, reducedMotion: o.reducedMotion, canModify: !!splat?.setWorkBufferModifier });
      o.onReveal("start", mode);
      if (mode === "instant") {
        skyAllowed = true;
        showSky();
        return finishReveal();
      }
      if (mode === "crossfade") {
        skyAllowed = true;
        showSky();
        const t = setTimeout(finishReveal, CROSSFADE_MS + 60);
        cleanups.push(() => clearTimeout(t));
        return;
      }
      const now = performance.now();
      clock.start(now);
      if (backdrop) backdrop.style.backgroundColor = "#080b0f";
      if (skipPending) clock.skip(now);
      waveOn = true;
    };
    app.on("update", () => {
      if (waveOn) {
        const p = clock.progress(performance.now());
        const film = o.showcasePoster && showcaseFrame(p, heroDist, extent);
        if (film && o.showcasePoster) {
          o.showcasePoster.style.transition = "none";
          o.showcasePoster.style.opacity = String(film.poster);
        }
        const r = film?.radius ?? revealRadius(p, extent);
        splat?.setParameter("uRevealR", r);
        const soft = film?.softness ?? revealSoftness(r);
        splat?.setParameter("uRevealSoft", soft);
        // Fast-forwarded by the user: the glow jumps to its end state instead of flashing through the short tail.
        const g = film ?? glowUniforms(p, o.frame.radius ?? 3, false);
        setGlow(glowOn && !clock.skipped() ? g.amount : 0, g.width, g.trail);
        if (p >= 1) {
          waveOn = false;
          endWave();
        }
      } else if (tailFrames > 0) {
        if (--tailFrames === 0) finishReveal();
      } else if (previewAt !== null) {
        if (interrupted || lodFailed) return stopWaves();
        const now = performance.now();
        // If full quality arrived during the preview, still play its sweep once, in sequence.
        if (fullReady && finalAt === null) finalAt = now;
        const wave = detailWave(now - previewAt, finalAt === null ? null : now - finalAt, heroDist);
        if (!wave) return stopWaves();
        const phase = fullReady ? "final" : "loading";
        if (mount.dataset.sweep !== phase) mount.dataset.sweep = phase;
        splat?.setParameter("uSweepR", wave.radius);
        setGlow(wave.amount, wave.width, wave.trail);
      }
    });

    // ---- streaming progress: each LOD file is its own gsplat asset. first = a file is loaded and sorted; full =
    // every requested file is in, the sky settled and nothing new for 500 ms / 6 frames. ----
    const isLod = (a: PC.Asset) => a.type === "gsplat" && /\/lod\/\d+_\d+\/meta\.json$/.test((a.file as { url?: string } | null)?.url ?? a.name ?? "");
    const added = new Set<number>();
    const loaded = new Set<number>();
    let lastChange = performance.now();
    let framesSince = 0;
    let firstLod = false;
    let sortedAfterFirst = 0;
    app.assets.on("add", (a: PC.Asset) => {
      if (!isLod(a)) return;
      added.add(a.id);
      lastChange = performance.now();
      framesSince = 0;
    });
    const onLoaded = (a: PC.Asset) => {
      if (!isLod(a)) return;
      loaded.add(a.id);
      lastChange = performance.now();
      framesSince = 0;
      firstLod = true;
      scheduleProgress();
    };
    app.assets.on("load", onLoaded);
    app.assets.on("error", (_err: unknown, a?: PC.Asset) => {
      if (a && isLod(a)) {
        lodFailed = true;
        onLoaded(a);
      }
    });
    app.scene.on("gsplat:sorted", () => {
      if (firstLod) sortedAfterFirst++;
    });
    app.on("frameend", () => {
      if (disposed) return;
      framesSince++;
      if (firstLod && !firstReady && (sortedAfterFirst > 0 || framesSince > 4)) {
        firstReady = true;
        emitProgress();
        o.onFirst();
        startReveal();
      }
      if (
        firstReady && !fullReady && skySettled && added.size > 0 && loaded.size >= added.size &&
        framesSince >= 6 && performance.now() - lastChange > 500
      ) {
        fullReady = true;
        emitProgress();
      }
    });

    const asset = new pc.Asset("splat", "gsplat", { url: o.urls.lodMeta, filename: "lod-meta.json" });
    app.assets.add(asset);
    asset.ready(() => {
      if (disposed) return;
      const e = new pc.Entity("splat", app);
      e.addComponent("gsplat", { asset, unified: true });
      if (o.frame.lodUp === "z") e.setEulerAngles(-90, 0, 0); // Blender Z-up tree -> the Y-up world (x, z, -y)
      const comp = e.gsplat as unknown as GsplatCompExt;
      splat = comp;
      if (o.poster && !o.reducedMotion && typeof comp.setWorkBufferModifier === "function") {
        // Hidden until the first level is drawn: radius -1 scales every splat to nothing, so the poster stays clean.
        comp.setWorkBufferModifier({ glsl: REVEAL_GLSL });
        comp.setParameter("uRevealO", new Float32Array(origin));
        comp.setParameter("uRevealR", -1);
        comp.setParameter("uRevealSoft", 0.001);
        comp.setParameter("uGlowCol", new Float32Array(REVEAL_GLOW.color));
        comp.setParameter("uGlow", 0);
        comp.setParameter("uSweepR", -1);
        comp.setParameter("uGlowW", 1);
        comp.setParameter("uGlowT", 1);
        comp.workBufferUpdate = pc.WORKBUFFER_UPDATE_ALWAYS;
      }
      app.root.addChild(e);
    });
    asset.on("error", (err: unknown) => !disposed && o.onError(String(err)));
    app.assets.load(asset);
    app.start();
  };

  run().catch((err) => {
    if (!disposed) o.onError(err instanceof Error ? err.message : String(err));
  });
  return { dispose, resetView: () => reset(), toggleFly: () => toggleFly(), setAutoRotate: (on) => setRotate(on), setNav: (n) => takeNav(n), getShot: () => readShot() };
}

/** First candidate URL that decodes (WebP first, PNG fallback) as an equirect cubemap, or null: no sky is fine. */
async function loadSky(
  pc: typeof PC,
  device: PC.GraphicsDevice,
  urls: string[],
  cleanups: Array<() => void>,
  isDisposed: () => boolean,
): Promise<PC.Texture | null> {
  for (const url of urls) {
    try {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = url;
      await img.decode(); // rejects on 404: try the next candidate, else keep the dark clear colour
      if (isDisposed()) return null;
      const source = new pc.Texture(device, {
        name: "sky-equirect",
        width: img.naturalWidth,
        height: img.naturalHeight,
        format: pc.PIXELFORMAT_RGBA8, // sRGB image treated as the engine's default (gamma) texture type
        mipmaps: false,
        projection: pc.TEXTUREPROJECTION_EQUIRECT,
        addressU: pc.ADDRESS_CLAMP_TO_EDGE,
        addressV: pc.ADDRESS_CLAMP_TO_EDGE,
        minFilter: pc.FILTER_LINEAR,
        magFilter: pc.FILTER_LINEAR,
      });
      source.setSource(img);
      const cube = pc.EnvLighting.generateSkyboxCubemap(source, 1024);
      cleanups.push(() => {
        source.destroy();
        cube.destroy();
      });
      return cube;
    } catch {
      /* next candidate */
    }
  }
  return null;
}
