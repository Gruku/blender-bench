"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mark } from "@/lib/perfMarks";
import { createSceneLoader, lightenForProxy, loadProgressive, prepareForDisplay } from "@/lib/progressiveGlb";
import { pickSceneCamera, type GltfLike } from "@/lib/sceneCamera";
import { clampClip, fitFovToViewport, lensShiftOffsetPx, parseHeroCamera, type HeroCamera } from "@/lib/heroCamera";
import { lightGizmoKind, type LightKind } from "@/lib/sceneLights";
import {
  applyModeLighting,
  buildNeutralRig,
  buildNeutralEnvironment,
  environmentIntensityFor,
  frameSubject,
  LIGHT_CAP,
  type NeutralRig,
} from "@/lib/sceneRig";
import { makeNeutralMatcap } from "@/lib/sceneMatcap";
import { buildGround, enableMeshShadows, frameLightShadow, setupKeyShadow } from "@/lib/sceneGround";
import {
  createShadingController,
  nextShadingMode,
  type ShadingController,
  type ShadingMode,
} from "@/lib/sceneShading";
import { PIE_DEADZONE, PIE_ITEMS, pieSelection, type PieAction } from "@/lib/pieMenu";
import { countGeometry, formatStats, type GeometryStats } from "@/lib/sceneStats";
import { flyDelta, flySpeed, isFlyKey, lookRotation, scaleSpeed } from "@/lib/flyNav";
import { readWirePref, writeWirePref } from "@/lib/wirePref";
import { readBonesPref, writeBonesPref } from "@/lib/bonesPref";
import { initialSceneSource, selectedSceneUrl, type SceneSource } from "@/lib/sceneSource";
import {
  cameraFromPose,
  isLocalChange,
  poseFromCamera,
  reconcileSettings,
  settingsEqual,
  type OrbitPose,
  type ViewerSettings,
} from "@/lib/viewerSync";
import { useImageModal } from "./ImageModal";
import ViewerToolsToggle from "./ViewerToolsToggle";
import { GlbPlayback } from "@/lib/glbPlayback";
import { useOrbitSyncVideo } from "./OrbitSync";
import { useEmbedPolicy } from "./EmbedPolicy";
import AnimationBar from "./AnimationBar";
import { useViewerSync } from "./ViewerSyncContext";
import ViewerLoading from "./ViewerLoading";
import TextureInspector from "./TextureInspector";
import { createFovFraming } from "@/lib/fovFraming";
import { reportWebglFailure } from "@/lib/webgl";
import { collectMaterials, gltfTextureMeta, listTextures, type GltfParserLike, type TextureEntry, type TextureLike } from "@/lib/textureInspect";

// Shadows are always on (the SHADOWS toggle was removed): meshes cast/receive and
// the shadow map stays enabled from the first frame. Kept as a named constant so
// applyShadowCasters still reads intent, and the map can be re-gated later if needed.
const SHADOWS_ON = true;
// A press shorter than this is a quick Z tap (cycle shading); holding past it opens
// the radial pie menu at the pointer (Blender's press-and-hold pie behaviour).
const PIE_HOLD_MS = 200;
// Idle before a paused turntable resumes (while the AUTO toggle is on). Long enough
// that a deliberate re-frame settles before rotation picks back up.
const AUTO_RESUME_MS = 3000;

const GIZMO_COLOR = 0xe8c05a;
// Texture inspector docking: a side panel inside the pane from this pane width up, else a sheet fixed to the window's bottom.
const TEX_SIDE_MIN_PANE = 700;
const TEX_SIDE_MIN = 300;
const TEX_SIDE_MAX = 420;
const SHADING_ACTIONS = new Set<PieAction>(["wire", "solid", "preview", "scene"]);
const SHADING_MODES: { id: ShadingMode; label: string }[] = [
  { id: "wire", label: "WIRE" },
  { id: "solid", label: "SOLID" },
  { id: "preview", label: "PREVIEW" },
  { id: "scene", label: "SCENE" },
];

function isShadingAction(action: PieAction): action is ShadingMode {
  return SHADING_ACTIONS.has(action);
}

function isToggleAction(action: PieAction): action is "ground" | "gizmos" | "auto" {
  return action === "ground" || action === "gizmos" || action === "auto";
}

function ToggleIcon({ on }: { on: boolean }) {
  return (
    <span className={on ? "toggle-icon on" : "toggle-icon"} aria-hidden="true">
      <i />
    </span>
  );
}

type Rig = NeutralRig;

/**
 * Shared per-mode lighting (sceneRig.applyModeLighting) plus the per-mode
 * neutral-IBL strength — env intensity lives on the scene, which the shared
 * helper deliberately doesn't own.
 */
function applyLighting(
  mode: ShadingMode,
  rig: Rig | null,
  ambient: THREE.AmbientLight | null,
  hasModel: boolean,
  scene: THREE.Scene | null,
): void {
  if (scene) scene.environmentIntensity = environmentIntensityFor(mode);
  applyModeLighting(mode, rig, ambient, hasModel);
}

/**
 * Set which lights cast shadows for the active mode + SHADOWS toggle. Model lights
 * cast in both lit modes; the synthetic key casts only in PREVIEW when the GLB has
 * no lights of its own; SCENE LIGHTS on a light-less GLB casts nothing (honest).
 * Flips castShadow only (shadowMap stays enabled → no recompile).
 */
function applyShadowCasters(
  mode: ShadingMode,
  shadows: boolean,
  key: THREE.DirectionalLight | null,
  modelLights: THREE.Light[],
  hasModel: boolean,
  renderer: THREE.WebGLRenderer | null,
): void {
  if (key) key.castShadow = false;
  for (const l of modelLights) l.castShadow = false;
  const casters: THREE.Light[] = hasModel ? modelLights : mode === "scene" || !key ? [] : [key];
  for (const l of casters) l.castShadow = shadows;
  if (renderer) renderer.shadowMap.needsUpdate = true;
}

/** Build a Blender-viewport-style wire gizmo (single accent color) for a light. */
function buildLightGizmo(light: THREE.Light, kind: LightKind, scale: number): THREE.Object3D {
  const mat = new THREE.LineBasicMaterial({ color: GIZMO_COLOR });
  const group = new THREE.Group();
  group.position.copy(light.getWorldPosition(new THREE.Vector3()));

  if (kind === "point") {
    group.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.OctahedronGeometry(scale)), mat));
  } else if (kind === "spot") {
    group.quaternion.copy(light.getWorldQuaternion(new THREE.Quaternion()));
    const h = scale * 4;
    const cone = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.ConeGeometry(scale * 1.5, h, 8)), mat);
    cone.rotation.x = Math.PI / 2; // open the cone along the light's -Z (forward)
    cone.position.z = -h / 2; // apex at the light, base out along the beam
    group.add(cone);
  } else {
    // directional: a ring at the light + a line along its beam direction
    group.quaternion.copy(light.getWorldQuaternion(new THREE.Quaternion()));
    const ring: THREE.Vector3[] = [];
    for (let i = 0; i <= 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      ring.push(new THREE.Vector3(Math.cos(a) * scale, Math.sin(a) * scale, 0));
    }
    group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(ring), mat));
    group.add(
      new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0, 0, -scale * 4),
        ]),
        mat,
      ),
    );
  }
  return group;
}

/**
 * Interactive GLB viewer in Era A viewport chrome. Opens on the RAW export (what a glb task is judged on); a
 * legacy material-preview bake, when the run has one, is an explicit "BAKED (legacy)" choice.
 * If the GLB embeds a camera (the contestant's own framing), the view OPENS from
 * that camera; otherwise it auto-frames from the model bounding box (Blender
 * User Persp). Two lit modes: PREVIEW shows the authored materials under
 * the viewer's own neutral rig (flattering, clearly labelled "viewer lighting");
 * SCENE LIGHTS shows them lit ONLY by the GLB's own KHR_lights_punctual lights (an
 * eval criterion — no rig; a light-less GLB gets a minimal ambient floor and reads
 * unlit). Model lights, when present, drive both modes and draw wire gizmos.
 * Orbit/zoom/pan, damping off; renderer/scene/controls disposed on unmount.
 */
/** Program count for the perf marks; names too when a QA script sets window.__SL_DEBUG. */
function programsDetail(r: THREE.WebGLRenderer | null): unknown {
  const programs = r?.info.programs ?? [];
  return (window as unknown as { __SL_DEBUG?: boolean }).__SL_DEBUG
    ? programs.map((p) => `${p.name}:${p.cacheKey.length}`).join("|")
    : programs.length;
}

/** Free GPU resources of a replaced model (proxy -> full swap). */
function disposeObject(root: THREE.Object3D) {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose?.();
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const m of mats) {
      for (const v of Object.values(m as unknown as Record<string, unknown>)) {
        if (v && (v as THREE.Texture).isTexture) (v as THREE.Texture).dispose();
      }
      m.dispose();
    }
  });
}

export default function SceneViewer({
  src,
  previewSrc,
  label,
  orbitSrc,
  initialMode = "scene",
  initialSource,
  initialWire,
  heroCameraSrc,
  inModal = false,
  viewKey,
  onStageChange,
  heroHeld = false,
  onHeroInteract,
  blindLabels = false,
}: {
  /** Raw evaluator-authored GLB. This artifact is never replaced by baking. */
  src: string;
  /** Legacy presentation GLB with procedural materials baked to textures (BAKED (legacy)). Never the default. */
  previewSrc?: string | null;
  label: string;
  /** Orbit-video URL (opaque token route on /vote), or null. When present it is
   *  shown as a picture-in-picture panel over the viewport — inline AND in the
   *  fullscreen modal (threaded through openScene). */
  orbitSrc?: string | null;
  initialMode?: ShadingMode;
  initialSource?: SceneSource;
  /** Wireframe overlay on open. Omit to use the remembered choice. */
  initialWire?: boolean;
  /** Blind vote: the texture inspector shows generic names, since texture / material / image names are authored by the model under test. */
  blindLabels?: boolean;
  /** renders/camera.json URL: when it loads, the view OPENS at the hero render's
   *  exact camera (preferred over the GLB camera, fitted to this viewport). */
  heroCameraSrc?: string | null;
  /** True for the instance hosted inside the fullscreen 3D modal: it ignores the
   *  shared modal-open gate (so its own Z/numpad/pie keys stay live) and hides its
   *  own expand button (no nesting). Default false for the inline viewers. */
  inModal?: boolean;
  /** Stable key (the contestant slug) under which this pane's live view is
   *  readable by the clip exporter. Omit for panes nothing exports from. */
  viewKey?: string;
  /** Reports which scene is on screen (and whether loading failed), so AUTO view can wait for the FULL scene. */
  /** AUTO view: the hero image covers this canvas. Window-level shortcuts (Z pie, numpad, fly) then do not
   *  act on the hidden scene; they report an interaction instead, which cancels the 2D to 3D transition. */
  heroHeld?: boolean;
  onHeroInteract?: () => void;
  onStageChange?: (stage: "none" | "proxy" | "full" | "full-failed", status: "loading" | "ready" | "error") => void;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  // The controls wrap onto 1-3 rows depending on width; the orbit PiP (phone layout) sits below however many.
  const chromeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = chromeRef.current;
    const host = el?.parentElement;
    if (!el || !host || typeof ResizeObserver === "undefined") return;
    const publish = () => host.style.setProperty("--vc-bottom", `${el.offsetTop + el.offsetHeight}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const heroCameraSrcRef = useRef(heroCameraSrc);
  heroCameraSrcRef.current = heroCameraSrc;
  const gizmoGroupRef = useRef<THREE.Group | null>(null);
  const groundGroupRef = useRef<THREE.Group | null>(null);
  // Viewer's synthetic rig (PREVIEW) + the SCENE-LIGHTS ambient floor; their
  // intensities are driven by the shading mode. shadowModelLightsRef holds the
  // GLB's own shadow-casting lights, hasModelRef whether any exist.
  const rigRef = useRef<{ hemi: THREE.HemisphereLight; key: THREE.DirectionalLight; fill: THREE.DirectionalLight } | null>(null);
  const ambientRef = useRef<THREE.AmbientLight | null>(null);
  const shadowModelLightsRef = useRef<THREE.Light[]>([]);
  const hasModelRef = useRef(false);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  // The live scene + the neutral-IBL environment (one PMREM per renderer). The
  // scene ref lets the mode-change effect drive environmentIntensity without
  // re-running the load effect; both env handles are disposed on unmount.
  const sceneRef = useRef<THREE.Scene | null>(null);
  const pmremRef = useRef<THREE.PMREMGenerator | null>(null);
  const envTextureRef = useRef<THREE.Texture | null>(null);
  const shadingRef = useRef<ShadingController | null>(null);
  const hoverRef = useRef(false);
  const heroHeldRef = useRef(heroHeld);
  heroHeldRef.current = heroHeld;
  const onHeroInteractRef = useRef(onHeroInteract);
  onHeroInteractRef.current = onHeroInteract;
  /** True (after reporting the interaction) while the hero covers the canvas: the key must not act. */
  const heroBlocksKey = () => {
    if (!heroHeldRef.current) return false;
    onHeroInteractRef.current?.();
    return true;
  };
  const { isOpen: modalOpen, openScene } = useImageModal();
  const { embed, autoplay } = useEmbedPolicy();
  // Register the PiP orbit video with the vote-booth sync controller (no-op off
  // /vote); keeps both slots' orbits frame-aligned during blind voting.
  const orbitSyncRef = useOrbitSyncVideo();
  // The modal-hosted instance must NOT gate its own keys on the shared modal-open
  // flag (that flag IS true because this instance is what's open) — force it false
  // so its Z/numpad/pie work; the inline instances still suspend while the modal is up.
  const effModalOpen = inModal ? false : modalOpen;
  const modalOpenRef = useRef(effModalOpen);
  modalOpenRef.current = effModalOpen;
  // Pointer position in viewer-local px (tracked for the Z-hold pie menu, which
  // opens around the cursor). Pie state: `pie` is the menu centre (viewer-local)
  // when open, `pieSel` the wedge the pointer is currently pointing at.
  const pointerRef = useRef({ x: 0, y: 0 });
  const zHeldRef = useRef(false);
  const zTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pie, setPie] = useState<{ x: number; y: number } | null>(null);
  const [pieSel, setPieSel] = useState<PieAction | null>(null);
  const [pieVector, setPieVector] = useState({ x: 0, y: 0 });
  const pieOpenRef = useRef(false);
  pieOpenRef.current = pie !== null;
  const pieSelRef = useRef<PieAction | null>(pieSel);
  pieSelRef.current = pieSel;
  // Camera/controls + framing captured at load, so the numpad view shortcuts
  // (below) can reposition the view without re-running the load effect.
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const framingRef = useRef<{ center: THREE.Vector3; dist: number } | null>(null);
  const defaultViewRef = useRef<{ pos: THREE.Vector3; target: THREE.Vector3 } | null>(null);
  const modelCamRef = useRef<{
    pos: THREE.Vector3;
    quat: THREE.Quaternion;
    fov: number | null;
    target: THREE.Vector3;
  } | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  // Which scene is on screen: the tiny proxy, the full scene, or the proxy after
  // the full download failed. `progress` is the live 0..1 of the pending download.
  const [stage, setStage] = useState<"none" | "proxy" | "full" | "full-failed">("none");
  const [progress, setProgress] = useState<number | null>(null);
  // Animation clips of the scene on screen (null when the GLB has none). The ref is what the render loop,
  // the sync bus and the load effect use; the state only exists so the controls bar re-renders when it is replaced.
  const [playback, setPlayback] = useState<GlbPlayback | null>(null);
  const playbackRef = useRef<GlbPlayback | null>(null);
  // LOOP is a per-viewer preference (on by default) that survives BAKED/RAW and run changes; play state does not.
  const loopPrefRef = useRef(true);
  const onStageChangeRef = useRef(onStageChange);
  onStageChangeRef.current = onStageChange;
  useEffect(() => {
    onStageChangeRef.current?.(stage, status);
  }, [stage, status]);
  const [fromCamera, setFromCamera] = useState(false);
  const [lightCount, setLightCount] = useState(0);
  const [gizmos, setGizmos] = useState(false);
  const [ground, setGround] = useState(false);
  const [tools, setTools] = useState(false); // phone: controls tucked away until asked for
  // Turntable auto-rotate. Default OFF everywhere — the blind booth needs identical
  // panes, so the default must not depend on anything. `auto` is the toggle; any
  // interaction pauses rotation and it resumes after AUTO_RESUME_MS idle while on.
  // Default ON (user preference): scenes turntable on their own until grabbed,
  // then resume after idle. Identical default in both blind panes.
  const [auto, setAuto] = useState(true);
  const [stats, setStats] = useState<GeometryStats | null>(null);
  // Texture inspector: the images the FULL scene carries, read from the GLB already loaded (null until it is on screen).
  // A side panel takes room from the canvas (insetRef) and the camera re-frames the narrower canvas (frameCamera), so it never hides
  // the model. On a narrow pane the inspector opens below the viewer in the page's flow, so it neither covers nor resizes the canvas.
  const [textures, setTextures] = useState<TextureEntry[] | null>(null);
  const [texOpen, setTexOpen] = useState(false);
  const [paneWidth, setPaneWidth] = useState(0);
  const texButtonRef = useRef<HTMLButtonElement>(null);
  const insetRef = useRef({ right: 0 });
  const refitRef = useRef<() => void>(() => {});
  const setFovRef = useRef<(fov: number) => void>(() => {});
  const [mode, setMode] = useState<ShadingMode>(initialMode);
  const [source, setSource] = useState<SceneSource>(() => initialSceneSource(previewSrc, initialSource));
  const activeSrc = selectedSceneUrl(src, previewSrc, source);
  // Wireframe overlay: independent of `mode`, remembered across pages (wirePref). Starts off for SSR
  // parity and adopts the remembered choice after mount unless the opener passed one explicitly.
  const [wire, setWire] = useState(initialWire ?? false);
  useEffect(() => {
    if (initialWire === undefined && readWirePref()) setWire(true);
  }, [initialWire]);
  const wireRef = useRef(wire);
  wireRef.current = wire;
  // Bone overlay: the skeleton drawn over the model (only offered when the GLB has one). Remembered like WIREFRAME;
  // `hasBones` describes the scene on screen and is refreshed on every install (proxy -> full swap too).
  const [bones, setBones] = useState(false);
  useEffect(() => {
    if (readBonesPref()) setBones(true);
  }, []);
  const bonesRef = useRef(bones);
  bonesRef.current = bones;
  const [hasBones, setHasBones] = useState(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Latch toggle state into refs so the (src-only) load effect reads current
  // values without re-running, and its closures apply them on first frame.
  const groundStateRef = useRef(ground);
  groundStateRef.current = ground;
  const gizmosStateRef = useRef(gizmos);
  gizmosStateRef.current = gizmos;
  const autoRef = useRef(auto);
  autoRef.current = auto;
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set by the load effect; lets the numpad view-jump handler (a separate effect)
  // pause + schedule-resume the turntable, since keyboard jumps fire no pointer event.
  const bumpAutoRotateRef = useRef<() => void>(() => {});

  // ---- First-person fly (per pane, never synced as a setting) ----
  // While flying, OrbitControls is disabled and the render loop moves the camera
  // from held keys; controls.target is kept a fixed distance ahead of the camera
  // so orbit resumes from the new viewpoint without a jump, and pose readers
  // (sync bus, clip exporter) keep working mid-flight.
  const [fly, setFly] = useState(false);
  const flyRef = useRef(false);
  const flyKeysRef = useRef(new Set<string>());
  const [flyScale, setFlyScale] = useState(1);
  const flyScaleRef = useRef(flyScale);
  flyScaleRef.current = flyScale;
  const flyRadiusRef = useRef(1);
  // True once pointer lock was granted; losing it then means "leave fly". If lock
  // is refused (unsupported/iframe), look falls back to left-drag.
  const flyLockedRef = useRef(false);
  const [flyLocked, setFlyLocked] = useState(false);
  const flyDragRef = useRef(false);
  const flyDirtyRef = useRef(false);

  // ---- Group sync (null when this viewer is standalone: run detail, modal) ----
  const sync = useViewerSync();
  const syncId = useId();
  // The last state we ADOPTED from a sibling. The publish effect compares against
  // it to tell "the user changed this" from "a sibling told us". A value stamp,
  // not a boolean: a boolean set here and cleared there only pairs up if the
  // adoption actually lands, and it need not (the source effect below re-asserts
  // this run's default in the same flush, which can net the adoption out to no
  // change at all — nothing then clears the flag and the pane silently stops
  // publishing). A stale stamp just fails to match and suppresses nothing.
  const lastAdoptedRef = useRef<ViewerSettings | null>(null);
  // True between OrbitControls' start/end. Pose is published ONLY while the user
  // is actually driving this pane — an idle pane that is auto-rotating fires
  // 'change' every frame, and broadcasting that would have every pane shoving
  // every other one around forever.
  const interactingRef = useRef(false);
  const lightCountRef = useRef(lightCount);
  lightCountRef.current = lightCount;
  const settings: ViewerSettings = { mode, source, ground, gizmos, auto, wire };
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Latched for the load effect, which is keyed on `src` alone and must not
  // re-run (rebuilding the whole scene) just because the bus or a callback
  // identity changed.
  const syncRef = useRef(sync);
  syncRef.current = sync;
  const syncIdRef = useRef(syncId);
  syncIdRef.current = syncId;

  /** Camera pose relative to THIS viewer's own framing — see OrbitPose. */
  const readPose = useCallback((): OrbitPose | null => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    const framing = framingRef.current;
    if (!camera || !controls || !framing) return null;
    return poseFromCamera(camera.position, controls.target, framing);
  }, []);

  const readPoseRef = useRef(readPose);
  readPoseRef.current = readPose;

  /** Re-inflate a sibling's pose against THIS viewer's framing and apply it. */
  const writePose = useCallback((pose: OrbitPose) => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    const framing = framingRef.current;
    if (!camera || !controls || !framing) return;
    if (flyRef.current) return; // the user is flying this pane; a sibling must not yank it
    const { position, target } = cameraFromPose(pose, framing);
    controls.target.set(target.x, target.y, target.z);
    camera.position.set(position.x, position.y, position.z);
    // A pane being driven from its sibling must not also spin itself — mirror the
    // same pause/resume the local pointer path gets, or the two motions compound.
    bumpAutoRotateRef.current();
    controls.update();
  }, []);

  // The settings this pane last actually rendered. Doubles as the mount guard
  // (null = we have never rendered, so nothing has changed and a fresh pane must
  // not stomp an established group). Deliberately ONE ref rather than a separate
  // "have I published yet" flag: StrictMode runs a mount's effects twice, and a
  // separate flag gets spent by the first pass, letting the second pass publish
  // the pane's pre-adoption defaults over the whole group.
  const knownRef = useRef<ViewerSettings | null>(null);
  useEffect(() => {
    if (!sync) return;
    const current: ViewerSettings = { mode, source, ground, gizmos, auto, wire };
    const known = knownRef.current;
    const adopted = lastAdoptedRef.current;
    // A stamp is only good for the render that follows the adoption; drop it on
    // every pass so a stale one can never suppress a later, genuine change.
    lastAdoptedRef.current = null;
    knownRef.current = current;
    if (known === null) return; // mount (and StrictMode's second pass: current === known)
    if (settingsEqual(known, current)) return; // nothing actually changed
    if (!isLocalChange(current, adopted)) return; // this exact state came from a sibling
    sync.publishSettings(syncId, current);
  }, [sync, syncId, mode, source, ground, gizmos, auto, wire]);

  // Publish a reader for this pane's live view, so the clip exporter can ask what
  // the user is actually looking at. A reader (not a snapshot) because the camera
  // changes every frame and only the value AT EXPORT TIME matters.
  useEffect(() => {
    if (!sync || !viewKey) return;
    return sync.registerView(viewKey, () => ({
      pose: readPoseRef.current(),
      settings: settingsRef.current,
    }));
  }, [sync, viewKey]);

  // Join the bus: adopt what the group already agreed on, then follow it.
  useEffect(() => {
    if (!sync) return;
    const applySettings = (incoming: ViewerSettings) => {
      const local = settingsRef.current;
      const next = reconcileSettings(incoming, local, {
        hasPreview: Boolean(previewSrc),
        hasLights: lightCountRef.current > 0,
      });
      if (settingsEqual(next, local)) return;
      lastAdoptedRef.current = next;
      setMode(next.mode);
      setSource(next.source);
      setGround(next.ground);
      setGizmos(next.gizmos);
      setAuto(next.auto);
      setWire(next.wire);
    };
    const leave = sync.join(syncId, {
      onSettings: applySettings,
      onPose: writePose,
      // A sibling's PLAY / PAUSE / scrub / LOOP: follow it (clamped to this scene's own length).
      onPlayback: (m) => {
        loopPrefRef.current = m.loop;
        playbackRef.current?.applyRemote(m);
      },
    });
    const agreed = sync.currentSettings();
    if (agreed) applySettings(agreed);
    return leave;
  }, [sync, syncId, previewSrc, writePose]);


  /** The person pressed PLAY / PAUSE / LOOP, picked a clip or scrubbed: remember LOOP and tell the synced panes. */
  const onAnimationAction = useCallback(() => {
    const pb = playbackRef.current;
    if (!pb) return;
    loopPrefRef.current = pb.loop;
    syncRef.current?.publishPlayback(syncIdRef.current, { playing: pb.playing, loop: pb.loop, time: pb.time });
  }, []);

  const exitFly = useCallback(() => {
    if (!flyRef.current) return;
    flyRef.current = false;
    flyKeysRef.current.clear();
    flyDragRef.current = false;
    const el = rendererRef.current?.domElement;
    const wasLocked = flyLockedRef.current;
    flyLockedRef.current = false; // before exitPointerLock, so its change event is a no-op
    if (wasLocked && el && document.pointerLockElement === el) document.exitPointerLock();
    setFly(false);
    const ctr = controlsRef.current;
    if (ctr) {
      ctr.enabled = true;
      ctr.update(); // target already sits on the view ray → no jump
    }
  }, []);

  const enterFly = useCallback(() => {
    const cam = cameraRef.current;
    const ctr = controlsRef.current;
    const el = rendererRef.current?.domElement;
    const f = framingRef.current;
    if (!cam || !ctr || !el || !f || flyRef.current) return;
    flyRef.current = true;
    // Orbit pivot distance to keep ahead of the camera, clamped to the model scale
    // so a far-out or point-blank orbit doesn't leave the pivot somewhere useless.
    flyRadiusRef.current = Math.min(Math.max(cam.position.distanceTo(ctr.target), f.dist * 0.05), f.dist * 2);
    ctr.enabled = false;
    ctr.autoRotate = false;
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = null;
    }
    // A turntable resuming after idle would spin the user away from where they flew.
    setAuto(false);
    flyKeysRef.current.clear();
    flyDirtyRef.current = false;
    setFly(true);
    try {
      const p = el.requestPointerLock() as unknown as Promise<void> | undefined;
      p?.catch?.(() => {}); // refused → drag-to-look fallback
    } catch {
      /* unsupported → drag-to-look fallback */
    }
  }, []);

  const closePie = useCallback(() => {
    setPie(null);
    setPieSel(null);
    setPieVector({ x: 0, y: 0 });
  }, []);

  // All persistent viewport controls share the same radial action path. Source is
  // intentionally one toggle slot so the menu stays at Blender's eight directions;
  // its live value makes the BAKED/RAW choice explicit before selection.
  const applyPieAction = useCallback((action: PieAction) => {
    if (isShadingAction(action)) {
      setMode(action);
      return;
    }
    if (action === "source") {
      if (previewSrc) setSource((current) => (current === "baked" ? "raw" : "baked"));
      return;
    }
    if (action === "ground") setGround((current) => !current);
    if (action === "gizmos" && lightCount > 0) setGizmos((current) => !current);
    if (action === "auto") setAuto((current) => !current);
  }, [previewSrc, lightCount]);

  const pieActionAvailable = (action: PieAction) => {
    if (action === "source") return Boolean(previewSrc);
    if (action === "gizmos") return lightCount > 0;
    return true;
  };
  const pieActionActive = (action: PieAction) => {
    if (isShadingAction(action)) return mode === action;
    if (action === "source") return Boolean(previewSrc);
    if (action === "ground") return ground;
    if (action === "gizmos") return lightCount > 0 && gizmos;
    return auto;
  };
  const pieActionValue = (action: PieAction) => {
    if (isShadingAction(action)) return mode === action ? "ACTIVE" : "";
    if (action === "source") return previewSrc ? (source === "baked" ? "BAKED (legacy)" : "RAW") : "RAW ONLY";
    if (action === "ground") return ground ? "ON" : "OFF";
    if (action === "gizmos") return lightCount > 0 ? (gizmos ? "ON" : "OFF") : "NO LIGHTS";
    return auto ? "ON" : "OFF";
  };

  // Vote panes and other long-lived shells can reuse this component for a new
  // run. Apply that run's default without interfering with in-run source clicks.
  // Keyed on the run's identity rather than firing on every run of the effect:
  // on mount the useState initialiser has ALREADY applied this default, so
  // re-asserting it here would only fight a source adopted from the sync group
  // (and, under StrictMode's double-invoke, fight it twice).
  const sourceRunRef = useRef<string | null>(null);
  useEffect(() => {
    const run = `${src}|${previewSrc ?? ""}|${initialSource ?? ""}`;
    if (sourceRunRef.current === run) return;
    const mounting = sourceRunRef.current === null;
    sourceRunRef.current = run;
    if (mounting) return;
    setSource(initialSceneSource(previewSrc, initialSource));
  }, [src, previewSrc, initialSource]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    mark("sl:viewer-mount");
    let disposed = false;
    setStatus("loading");
    setStage("none");
    setProgress(null);
    setPlayback(null);
    setHasBones(false);
    setFromCamera(false);
    setLightCount(0);
    setStats(null);
    setTextures(null);

    // The 3D canvas is the pane minus a side-docked texture inspector (if open).
    const viewSize = () => ({ w: Math.max(0, mount.clientWidth - insetRef.current.right), h: mount.clientHeight });
    const width = viewSize().w || 320;
    const height = viewSize().h || 220;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x45474b);
    // Viewer's neutral rig for PREVIEW mode (a warm key + cool fill give geometry
    // shading contrast); plus a SCENE-LIGHTS ambient floor. All start at 0 and are
    // driven by applyLighting once the GLB (and its own lights) are known. Ground/
    // grid is model-sized and added after load too (default OFF, toggleable).
    const rig = buildNeutralRig(scene);
    const { key } = rig;
    const ambient = new THREE.AmbientLight(0xffffff, 0);
    scene.add(ambient);
    rigRef.current = rig;
    ambientRef.current = ambient;

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 2000);
    camera.position.set(6, 5, 6);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch {
      // No context: an error thrown here would take the whole page down. The slots switch to their 2D renders.
      reportWebglFailure();
      setStatus("error");
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    // Shadow maps stay enabled; casters are picked per shading mode (no shader
    // recompile), so meshes compile shadow-ready from the first frame.
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.setSize(width, height);
    rendererRef.current = renderer;
    mount.appendChild(renderer.domElement);

    // Neutral IBL so metallic materials have a studio to reflect (pure metals are
    // black voids under punctual lights alone). One PMREM per renderer; its
    // strength is driven per shading mode by applyLighting/environmentIntensityFor.
    sceneRef.current = scene;
    const env = buildNeutralEnvironment(renderer);
    scene.environment = env.texture;
    pmremRef.current = env.pmrem;
    envTextureRef.current = env.texture;

    const controls = new OrbitControls(camera, renderer.domElement);
    cameraRef.current = camera;
    controlsRef.current = controls;
    controls.enableDamping = false;
    controls.enablePan = true;
    controls.enableZoom = true;
    controls.autoRotateSpeed = 0.8;
    // Resumable turntable: OFF by default (the AUTO toggle drives `autoRef`).
    // autoRotate pivots around controls.target, set in both framing modes. Any
    // pointer interaction (OrbitControls 'start') pauses it; on release ('end') it
    // resumes after AUTO_RESUME_MS idle, but only while the toggle is still on — so
    // after nudging the model the user gets the spin back without re-toggling.
    const scheduleResume = () => {
      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = setTimeout(() => {
        resumeTimerRef.current = null;
        if (autoRef.current && controlsRef.current) controlsRef.current.autoRotate = true;
      }, AUTO_RESUME_MS);
    };
    const pauseAutoRotate = () => {
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
      controls.autoRotate = false;
    };
    // Exposed for the (separate) numpad effect, which jumps the view via keyboard
    // and so never fires OrbitControls' pointer 'start'/'end' — it nudges here.
    bumpAutoRotateRef.current = () => {
      pauseAutoRotate();
      if (autoRef.current) scheduleResume();
    };
    // Pose is broadcast only between 'start' and 'end' — i.e. only while a human
    // is driving THIS pane. 'change' also fires every frame of an auto-rotate and
    // once for each pose we apply from a sibling; publishing those would turn the
    // group into a feedback loop.
    const onInteractStart = () => {
      heroFitLive = false;
      interactingRef.current = true;
      pauseAutoRotate();
    };
    const onInteractEnd = () => {
      interactingRef.current = false;
      if (autoRef.current) scheduleResume();
    };
    const onControlsChange = () => {
      if (!interactingRef.current) return;
      const bus = syncRef.current;
      if (!bus?.cameraEnabled) return;
      const pose = readPoseRef.current();
      if (pose) bus.publishPose(syncIdRef.current, pose);
    };
    controls.addEventListener("start", onInteractStart);
    controls.addEventListener("end", onInteractEnd);
    controls.addEventListener("change", onControlsChange);

    let heroCam: HeroCamera | null = null;
    let heroCamReady: Promise<void> = Promise.resolve();
    // Hero fit stays live (fov + lens shift follow the pane size) until the user
    // moves the camera; after that their view is theirs.
    let heroFitLive = false;
    const applyHeroFit = (w: number, h: number) => {
      if (!heroCam) return;
      camera.fov = fitFovToViewport(heroCam, w / h);
      const o = lensShiftOffsetPx(heroCam, w, h);
      if (o.x !== 0 || o.y !== 0) camera.setViewOffset(w, h, o.x, o.y, w, h);
      else camera.clearViewOffset();
      if (modelCamRef.current) modelCamRef.current.fov = camera.fov;
    };
    // Frame the canvas (w × h), which is narrower than the pane while a side inspector is docked. The hero framing is re-fitted to
    // the canvas; a camera the user has moved keeps the same horizontal extent by widening its vertical fov (position and target
    // are untouched, so SYNC CAM still syncs them; only fov differs per pane). Either way the whole framed scene stays visible.
    const fovFraming = createFovFraming();
    const frameCamera = (w: number, h: number) => {
      const full = mount.clientWidth / Math.max(1, mount.clientHeight);
      camera.aspect = w / h;
      if (heroFitLive) {
        applyHeroFit(w, h);
        fovFraming.markApplied(full, w / h);
      } else camera.fov = fovFraming.apply(camera.fov, full, w / h);
      camera.updateProjectionMatrix();
    };
    // Progressive load: the proxy (or web GLB) installs first, then the full scene
    // REPLACES it in place (`swap`): same camera, same shading mode, same toggles.
    let modelRoot: THREE.Object3D | null = null;
    let keyTarget: THREE.Object3D | null = null;
    const abort = new AbortController();
    const sceneLoader = createSceneLoader(renderer);
    // Detach the installed model's bookkeeping and return a disposer. The old model
    // stays on screen until the replacement is compiled and uploaded (prepareForDisplay),
    // then the disposer runs: no frame is ever lost to shader compile or texture upload.
    const detachModel = () => {
      const prev = {
        root: modelRoot,
        gizmo: gizmoGroupRef.current,
        ground: groundGroupRef.current,
        key: keyTarget,
        shading: shadingRef.current,
      };
      // Hidden (not removed) while the replacement compiles, so the scene is in its
      // final state for prepareForDisplay; the render loop is paused meanwhile.
      for (const o of [prev.gizmo, prev.ground, prev.root]) if (o) o.visible = false;
      return {
        prev,
        dispose: () => {
          if (!prev.root) return;
          prev.shading?.set("preview"); // reattach authored materials so they dispose below
          prev.shading?.dispose();
          for (const o of [prev.gizmo, prev.ground, prev.key, prev.root]) if (o) scene.remove(o);
          disposeObject(prev.root);
        },
        /** The replacement failed: the previous model is the live one again. */
        restore: () => {
          for (const o of [prev.gizmo, prev.ground, prev.root]) if (o) o.visible = true;
          modelRoot = prev.root;
          gizmoGroupRef.current = prev.gizmo;
          groundGroupRef.current = prev.ground;
          keyTarget = prev.key;
          shadingRef.current = prev.shading;
        },
      };
    };
    let renderPaused = false;
    // Playback built for the scene being installed; it replaces playbackRef only once that scene is on screen.
    let pendingPlayback: GlbPlayback | null = null;
    // Any failure while installing must not leave the render loop paused or the half-built
    // model in the scene (proxy and full drawing together, nothing disposed).
    const installModel = async (gltf: GLTF, swap: boolean) => {
      if (disposed) return;
      const prev = swap ? detachModel() : null;
      let ok = false;
      try {
        await installModelBody(gltf, prev);
        ok = true;
      } finally {
        if (!ok) {
          renderPaused = false;
          const p = prev?.prev;
          const created = (o: THREE.Object3D | null, old: THREE.Object3D | null | undefined) => (o && o !== old ? o : null);
          for (const o of [
            created(gizmoGroupRef.current, p?.gizmo),
            created(groundGroupRef.current, p?.ground),
            created(keyTarget, p?.key),
            gltf.scene,
          ])
            if (o) scene.remove(o);
          if (shadingRef.current && shadingRef.current !== p?.shading) {
            shadingRef.current.set("preview");
            shadingRef.current.dispose();
          }
          pendingPlayback?.dispose();
          pendingPlayback = null;
          disposeObject(gltf.scene);
          if (prev) prev.restore();
          else {
            modelRoot = null;
            gizmoGroupRef.current = null;
            groundGroupRef.current = null;
            keyTarget = null;
            shadingRef.current = null;
          }
        }
      }
    };
    const installModelBody = async (gltf: GLTF, disposePrev: ReturnType<typeof detachModel> | null) => {
        const swap = disposePrev !== null;
        gizmoGroupRef.current = null;
        modelRoot = gltf.scene;
        // The canvas keeps the previous frame while the new model compiles with the
        // render loop paused; nothing is drawn (or recompiled) until it is ready.
        renderPaused = true;
        scene.add(gltf.scene);
        scene.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(gltf.scene);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        const maxDim = Math.max(size.x, size.y, size.z) || 1;
        camera.near = maxDim / 100;
        camera.far = maxDim * 100;
        if (heroCam) {
          const clip = clampClip(heroCam, maxDim);
          camera.near = clip.near;
          camera.far = clip.far;
        }

        // The subject-aware framing is this pane's MEASURING STICK, not its
        // opening camera: camera poses are expressed relative to it (lib/viewerSync)
        // so they can cross to a sibling pane or to the clip exporter, and the
        // numpad axis views pivot on it. It MUST be frameSubject() in every
        // branch — the exporter and the sync bus both re-inflate poses against
        // frameSubject(), and a pane measuring against anything else would scale
        // every ratio wrongly (a ground plane sets the full box ~10x larger than
        // the subject, so a mirrored or exported view would land nowhere near).
        // Which camera the view OPENS from is a separate question, answered below.
        const subject = frameSubject(gltf.scene);

        if (swap) {
          // Camera world pose is untouched; only the measuring stick follows the new
          // geometry (poses are relative to it, see lib/viewerSync).
          framingRef.current = { center: subject.center.clone(), dist: subject.dist };
          camera.updateProjectionMatrix();
        } else {
        const sceneCam = pickSceneCamera(gltf as unknown as GltfLike) as
          | (THREE.Object3D & { fov?: number })
          | null;
        // Opening camera: the hero render's exact camera (camera.json) when present,
        // else the contestant's GLB camera. The hero fov is fitted to this
        // viewport so the whole hero frame stays visible at any pane aspect.
        const open = heroCam
          ? {
              wpos: new THREE.Vector3(...heroCam.position),
              wquat: new THREE.Quaternion(...heroCam.quaternion).normalize(),
              fov: null as number | null, // set by applyHeroFit below (fov + lens shift)
            }
          : sceneCam
            ? {
                wpos: sceneCam.getWorldPosition(new THREE.Vector3()),
                wquat: sceneCam.getWorldQuaternion(new THREE.Quaternion()),
                fov: typeof sceneCam.fov === "number" ? sceneCam.fov : null,
              }
            : null;
        if (open) {
          // Open from that camera: position/orientation verbatim,
          // pivot placed along the view direction at the scene-center distance.
          const { wpos, wquat } = open;
          camera.position.copy(wpos);
          camera.quaternion.copy(wquat);
          if (open.fov !== null) camera.fov = open.fov;
          if (heroCam) {
            heroFitLive = true;
            applyHeroFit(viewSize().w || 1, viewSize().h || 1);
            open.fov = camera.fov;
          }
          // The camera's own fov is what "restore camera" returns to; the inspector's re-framing is applied on top of it.
          {
            const v = viewSize();
            fovFraming.reset();
            if (v.w > 0 && v.h > 0) frameCamera(v.w, v.h);
          }
          const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(wquat);
          const dist = wpos.distanceTo(center) || maxDim;
          controls.target.copy(wpos.clone().add(forward.multiplyScalar(dist)));
          setFromCamera(true);
          // Numpad view targets: axis views orbit the subject center; frame/reset
          // and the camera key restore this contestant camera verbatim (from
          // defaultViewRef/modelCamRef — the framing below does not touch them).
          framingRef.current = { center: subject.center.clone(), dist: subject.dist };
          defaultViewRef.current = { pos: wpos.clone(), target: controls.target.clone() };
          modelCamRef.current = {
            pos: wpos.clone(),
            quat: wquat.clone(),
            fov: open.fov,
            target: controls.target.clone(),
          };
        } else {
          // No contestant camera: open FROM the subject framing (which is also the
          // measuring stick above) — it excludes big flat ground/water planes so
          // the real model centers the view, not the terrain.
          const { center: fcenter, dist } = subject;
          camera.position.set(fcenter.x + dist, fcenter.y + dist * 0.7, fcenter.z + dist);
          controls.target.copy(fcenter);
          // Numpad view targets: axis views orbit the subject center; frame/reset
          // restore this auto-frame. No contestant camera to jump to here.
          framingRef.current = { center: fcenter.clone(), dist };
          defaultViewRef.current = { pos: camera.position.clone(), target: fcenter.clone() };
          modelCamRef.current = null;
        }
        camera.updateProjectionMatrix();
        controls.update();
        if (autoRef.current) controls.autoRotate = true; // AUTO already on before load finished
        }

        // Geometry complexity for the viewport chrome (total across all meshes).
        setStats(countGeometry(gltf.scene));

        // Model-authored lights (GLTFLoader instantiates KHR_lights_punctual as
        // THREE.Light). These drive BOTH lit modes and get a wire gizmo each; their
        // presence is exactly what SCENE LIGHTS renders. PREVIEW keeps its bright
        // neutral rig regardless; applyLighting (below) sets the rig per mode.
        // NB: captures made before the harness added export_lights (0594ece,
        // 2026-07-14) carry no lights, so SCENE LIGHTS reads dark on them; runs from
        // the next eval batch onward export point/spot/sun lights and light it for
        // real. (Area/world/emissive lights glTF can't carry — see lighting.json.)
        const modelLights: THREE.Light[] = [];
        gltf.scene.traverse((o) => {
          if ((o as THREE.Light).isLight) modelLights.push(o as THREE.Light);
        });
        const hasModel = modelLights.length > 0;
        hasModelRef.current = hasModel;
        if (hasModel) {
          const gizmoGroup = new THREE.Group();
          const gizmoScale = maxDim * 0.06;
          for (const light of modelLights) {
            const kind = lightGizmoKind(light as unknown as Parameters<typeof lightGizmoKind>[0]);
            if (!kind) continue;
            light.intensity = Math.min(light.intensity, LIGHT_CAP[kind]);
            gizmoGroup.add(buildLightGizmo(light, kind, gizmoScale));
          }
          gizmoGroup.visible = gizmosStateRef.current;
          scene.add(gizmoGroup);
          gizmoGroupRef.current = gizmoGroup;
          setLightCount(modelLights.length);
        }

        // Shadow rig: meshes cast + receive. Frame the model's own lights AND the
        // synthetic key (whichever casts, per mode) so shadows cover the model.
        enableMeshShadows(gltf.scene);
        // The proxy casts no shadows: no shadow-depth programs to link on its first frame.
        if (gltf.scene.userData.slProxy) gltf.scene.traverse((o) => { o.castShadow = false; });
        const shadowModelLights: THREE.Light[] = [];
        for (const light of modelLights) {
          if (!lightGizmoKind(light as unknown as Parameters<typeof lightGizmoKind>[0])) continue;
          frameLightShadow(light, box);
          shadowModelLights.push(light);
        }
        shadowModelLightsRef.current = shadowModelLights;
        keyTarget = new THREE.Object3D();
        scene.add(keyTarget);
        setupKeyShadow(key, keyTarget, box);

        // Light the scene + pick shadow casters for the mode active at load time.
        applyLighting(modeRef.current, rigRef.current, ambientRef.current, hasModel, sceneRef.current);
        applyShadowCasters(modeRef.current, SHADOWS_ON, key, shadowModelLights, hasModel, renderer);

        // Model-sized ground (grid + shadow catcher), default OFF and toggleable.
        const groundGroup = buildGround(box);
        groundGroup.visible = groundStateRef.current;
        scene.add(groundGroup);
        groundGroupRef.current = groundGroup;

        // Animation clips: built BEFORE the shading controller so the wireframe overlay's skinned copies
        // inherit the un-culled skinned meshes, and bound to THIS scene (the proxy and the full scene each get
        // their own mixer). Starts paused at frame 0; a swap continues from the proxy's state in place below.
        pendingPlayback = gltf.animations?.length
          ? new GlbPlayback(gltf.scene, gltf.animations, { loop: loopPrefRef.current })
          : null;

        // Bind viewport-shading control to this GLB. Uses the current mode via
        // ref so a mode switch made while loading isn't lost to a stale closure.
        shadingRef.current = createShadingController(gltf.scene, {
          matcap: makeNeutralMatcap(),
          initial: modeRef.current,
          overlay: wireRef.current,
          bones: bonesRef.current,
        });

        await prepareForDisplay(renderer, scene, camera, gltf.scene, abort.signal);
        if (disposed) return;
        mark(swap ? "sl:full-prepared" : "sl:proxy-prepared", programsDetail(renderer));
        disposePrev?.dispose();
        {
          const old = playbackRef.current;
          const next = pendingPlayback;
          pendingPlayback = null;
          if (next && old?.hasClips) {
            // Proxy -> full scene: same moment and play/pause; the clip only if the person picked one (else the full scene's default).
            next.restore(old.state);
          }
          old?.dispose();
          playbackRef.current = next;
          setPlayback(next);
          setHasBones(shadingRef.current?.hasBones() ?? false);
        }
        renderPaused = false;
        setStatus("ready");
    };
    const startLoad = () => {
      let installed = false;
      loadProgressive(activeSrc, sceneLoader, abort.signal, {
        onProgress: (step, f) => {
          if (disposed) return;
          // The bar tracks the download the viewer is waiting on: the proxy until it
          // shows, then the full scene.
          if (step.stage === "full" || !installed) setProgress(f);
        },
        onScene: async (gltf, step) => {
          await heroCamReady;
          if (disposed) return;
          if (step.stage === "proxy") lightenForProxy(gltf.scene);
          // The proxy has stripped materials; the full scene's own are what the texture inspector lists (read before shading swaps them).
          else setTextures(listTextures(collectMaterials(gltf.scene), (t: TextureLike) => gltfTextureMeta(gltf.parser as unknown as GltfParserLike, t)));
          await installModel(gltf, installed);
          if (disposed) return;
          installed = true;
          mark(`sl:${step.stage}-installed`);
          // Stall probe for QA: longest main-thread gap between frames after install.
          requestAnimationFrame(() =>
            requestAnimationFrame(() => mark(`sl:${step.stage}-frame`, programsDetail(rendererRef.current))),
          );
          if (step.stage === "full") {
            setStage("full");
            setProgress(null);
          } else {
            setStage("proxy");
          }
        },
      }).then((full) => {
        if (disposed) return;
        if (!installed) setStatus("error");
        else if (!full) setStage("full-failed");
      });
    };
    // The hero camera is optional: any failure just falls back to the GLB camera /
    // auto-frame. Its (small) fetch runs in parallel with the scene download; the
    // first install waits for it so the view still opens at the hero camera.
    const heroCamSrc = heroCameraSrcRef.current;
    heroCamReady = (heroCamSrc
      ? fetch(heroCamSrc).then((r) => (r.ok ? r.json() : null)).then(parseHeroCamera).catch(() => null)
      : Promise.resolve(null)
    ).then((hc) => {
      heroCam = hc;
    });
    startLoad();

    let raf = 0;
    let boneStamp: { pb: GlbPlayback | null; time: number; clip: string | undefined } = { pb: null, time: NaN, clip: undefined };
    let last = performance.now();
    const fwd = new THREE.Vector3();
    const animate = () => {
      raf = requestAnimationFrame(animate);
      const now = performance.now();
      const dt = Math.min((now - last) / 1000, 0.1); // clamp: a background tab must not teleport
      last = now;
      if (flyRef.current) {
        const keys = flyKeysRef.current;
        const f = framingRef.current;
        if (keys.size > 0 && f) {
          const d = flyDelta(camera.quaternion, keys, dt, flySpeed(f.dist, flyScaleRef.current, keys));
          if (d.lengthSq() > 0) {
            camera.position.add(d);
            flyDirtyRef.current = true;
          }
        }
        if (flyDirtyRef.current) {
          flyDirtyRef.current = false;
          fwd.set(0, 0, -1).applyQuaternion(camera.quaternion);
          controls.target.copy(camera.position).addScaledVector(fwd, flyRadiusRef.current);
          const bus = syncRef.current;
          if (bus?.cameraEnabled) {
            const pose = readPoseRef.current();
            if (pose) bus.publishPose(syncIdRef.current, pose);
          }
        }
      } else {
        controls.update();
      }
      playbackRef.current?.tick(dt); // free while paused
      {
        // After the mixer: bones follow the playing clip and scrubbing; a paused, untouched pose is not re-read.
        const pb = playbackRef.current;
        const clip = pb?.selected?.id;
        const posed = pb !== boneStamp.pb || (pb !== null && (pb.playing || pb.time !== boneStamp.time || clip !== boneStamp.clip));
        boneStamp = { pb, time: pb?.time ?? NaN, clip };
        shadingRef.current?.updateBones(posed);
      }
      if (!renderPaused) renderer.render(scene, camera);
    };
    animate();

    // ResizeObserver (not window resize) so the canvas re-fits when a hidden
    // window is revealed by the view-mode bar (clientWidth goes 0 → real).
    const refit = () => {
      const { w, h } = viewSize();
      if (w === 0 || h === 0) return;
      frameCamera(w, h);
      renderer.setSize(w, h);
    };
    refitRef.current = refit;
    // Setting the camera to an unscaled fov (the contestant camera) goes through the same framing as everything else.
    setFovRef.current = (fov: number) => {
      camera.fov = fov;
      fovFraming.reset();
      refit();
    };
    refit(); // a scene reloaded while the inspector is open starts from the same framing
    const ro = new ResizeObserver(() => {
      setPaneWidth(mount.clientWidth);
      // Hidden (the 2D layout, a hidden window): an inspector left open would describe a viewer nobody can see, and keep its Esc.
      if (mount.clientWidth === 0) setTexOpen(false);
      refit();
    });
    ro.observe(mount);

    return () => {
      disposed = true;
      abort.abort();
      sceneLoader.dispose();
      cancelAnimationFrame(raf);
      pendingPlayback?.dispose();
      pendingPlayback = null;
      playbackRef.current?.dispose();
      playbackRef.current = null;
      ro.disconnect();
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
      bumpAutoRotateRef.current = () => {};
      // The canvas is about to go (unmount or BAKED/RAW swap): leave fly cleanly so
      // the next canvas starts in orbit and no pointer lock dangles.
      if (flyRef.current) {
        flyRef.current = false;
        flyKeysRef.current.clear();
        flyLockedRef.current = false;
        if (document.pointerLockElement === renderer.domElement) document.exitPointerLock();
        setFly(false);
      }
      // Unmounting mid-drag would otherwise strand the flag on, so a remounted
      // viewer could publish pose it was never given.
      interactingRef.current = false;
      controls.removeEventListener("start", onInteractStart);
      controls.removeEventListener("end", onInteractEnd);
      controls.removeEventListener("change", onControlsChange);
      controls.dispose();
      // Reattach authored materials so the scene traverse below disposes them,
      // then free the shading controller's own override materials + matcap.
      shadingRef.current?.set("preview");
      shadingRef.current?.dispose();
      shadingRef.current = null;
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose?.();
        const mat = mesh.material;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else mat?.dispose?.();
      });
      // Free the neutral-IBL environment (PMREM render target + prefiltered texture)
      // before the renderer goes.
      scene.environment = null;
      envTextureRef.current?.dispose();
      pmremRef.current?.dispose();
      envTextureRef.current = null;
      pmremRef.current = null;
      renderer.dispose();
      // Hand the context back now: browsers cap live contexts, and each new pair builds new viewers.
      renderer.forceContextLoss?.();
      gizmoGroupRef.current = null;
      groundGroupRef.current = null;
      shadowModelLightsRef.current = [];
      sceneRef.current = null;
      rigRef.current = null;
      ambientRef.current = null;
      rendererRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
      framingRef.current = null;
      defaultViewRef.current = null;
      modelCamRef.current = null;
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, [activeSrc]);

  // Toggle gizmo visibility without reloading the scene.
  useEffect(() => {
    if (gizmoGroupRef.current) gizmoGroupRef.current.visible = gizmos;
  }, [gizmos]);

  // Toggle the ground/grid without reloading the scene.
  useEffect(() => {
    if (groundGroupRef.current) groundGroupRef.current.visible = ground;
  }, [ground]);

  // Drive the turntable from the AUTO toggle without reloading. On → spin now;
  // off → stop and cancel any pending idle-resume. (Interaction pause/resume is
  // wired to OrbitControls in the load effect and keeps working while on.)
  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    if (auto) {
      controls.autoRotate = true;
    } else {
      controls.autoRotate = false;
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
    }
  }, [auto]);

  // Apply the shading mode: swap materials (WIRE/SOLID) and re-light + re-pick
  // shadow casters for PREVIEW vs SCENE LIGHTS. No reload, camera intact.
  useEffect(() => {
    shadingRef.current?.set(mode);
    applyLighting(mode, rigRef.current, ambientRef.current, hasModelRef.current, sceneRef.current);
    applyShadowCasters(
      mode,
      SHADOWS_ON,
      rigRef.current?.key ?? null,
      shadowModelLightsRef.current,
      hasModelRef.current,
      rendererRef.current,
    );
  }, [mode]);

  // Bone overlay on/off: the skeleton drawn over whatever is shown, no reload.
  useEffect(() => {
    shadingRef.current?.setBones(bones);
  }, [bones]);

  // Wireframe overlay on/off: edges drawn over the current shaded mode, no reload.
  useEffect(() => {
    shadingRef.current?.setOverlay(wire);
  }, [wire]);

  // Blender muscle memory: Z over the hovered viewport controls shading. A quick
  // tap cycles (preview → scene → solid → wire); holding past PIE_HOLD_MS opens a
  // radial pie menu at the cursor, and releasing while pointing at a wedge applies
  // that mode. OrbitControls ignores key events here, so there's no conflict.
  useEffect(() => {
    const clearHold = () => {
      if (zTimerRef.current) {
        clearTimeout(zTimerRef.current);
        zTimerRef.current = null;
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && pieOpenRef.current) {
        e.preventDefault();
        zHeldRef.current = false;
        clearHold();
        closePie();
        return;
      }
      if (e.key.toLowerCase() !== "z" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.repeat) return; // ignore OS key auto-repeat — one press = one gesture
      if (!hoverRef.current || modalOpenRef.current || pieOpenRef.current) return;
      if (heroBlocksKey()) return;
      e.preventDefault();
      zHeldRef.current = true;
      clearHold();
      zTimerRef.current = setTimeout(() => {
        if (!zHeldRef.current) return;
        setPie({ ...pointerRef.current }); // open around the cursor
        setPieSel(null);
        setPieVector({ x: 0, y: 0 });
      }, PIE_HOLD_MS);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "z" || !zHeldRef.current) return;
      zHeldRef.current = false;
      clearHold();
      if (pieOpenRef.current) {
        const sel = pieSelRef.current;
        if (sel) applyPieAction(sel); // released while pointing at a wedge → apply it
        closePie();
      } else {
        setMode((m) => nextShadingMode(m)); // quick tap → cycle
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      clearHold();
    };
  }, [applyPieAction, closePie]);

  // While the pie is open, arm the wedge the pointer points at (direction from the
  // menu centre), tracked on window so a drag past the viewport edge still selects.
  useEffect(() => {
    if (!pie) return;
    const onMove = (e: PointerEvent) => {
      const mount = mountRef.current;
      if (!mount) return;
      const rect = mount.getBoundingClientRect();
      const x = e.clientX - rect.left - pie.x;
      const y = e.clientY - rect.top - pie.y;
      setPieVector({ x, y });
      const next = pieSelection(x, y, PIE_DEADZONE);
      setPieSel(next && pieActionAvailable(next) ? next : null);
    };
    window.addEventListener("pointermove", onMove);
    return () => window.removeEventListener("pointermove", onMove);
  }, [pie, previewSrc, lightCount]);

  // Blender muscle memory: the numpad drives the view of the *hovered* viewport
  // (same hover scope as Z, so keys go to the one your pointer is over — two
  // viewports never both react). Keyed off e.code so they fire regardless of
  // NumLock, and stay clear of the top-row digits the vote page uses.
  //   1/3/7 = front/right/top · 0 = contestant camera (if any) · . or Home = frame
  useEffect(() => {
    const applyView = (pos: THREE.Vector3, target: THREE.Vector3) => {
      const cam = cameraRef.current;
      const ctr = controlsRef.current;
      if (!cam || !ctr) return;
      bumpAutoRotateRef.current(); // pause the turntable; it resumes after idle if AUTO is on
      cam.position.copy(pos);
      ctr.target.copy(target);
      cam.updateProjectionMatrix();
      ctr.update();
    };
    const axisView = (dir: THREE.Vector3) => {
      const f = framingRef.current;
      if (f) applyView(f.center.clone().add(dir.multiplyScalar(f.dist)), f.center.clone());
    };
    const onKey = (e: KeyboardEvent) => {
      if (!hoverRef.current || modalOpenRef.current || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code.startsWith("Numpad") || e.code === "Home") {
        if (heroBlocksKey()) return;
      }
      switch (e.code) {
        case "Numpad1": // front (look toward -Z)
          e.preventDefault();
          axisView(new THREE.Vector3(0, 0, 1));
          break;
        case "Numpad3": // right (look toward -X)
          e.preventDefault();
          axisView(new THREE.Vector3(1, 0, 0));
          break;
        case "Numpad7": // top (look down; tiny tilt avoids gimbal lock)
          e.preventDefault();
          axisView(new THREE.Vector3(0, 1, 0.0001));
          break;
        case "Numpad0": {
          // Jump to the contestant's own camera; no-op when auto-framed.
          const m = modelCamRef.current;
          const cam = cameraRef.current;
          const ctr = controlsRef.current;
          if (!m || !cam || !ctr) return;
          e.preventDefault();
          bumpAutoRotateRef.current(); // pause; resumes after idle if AUTO is on
          cam.position.copy(m.pos);
          cam.quaternion.copy(m.quat);
          if (m.fov !== null) setFovRef.current(m.fov);
          ctr.target.copy(m.target);
          cam.updateProjectionMatrix();
          ctr.update();
          break;
        }
        case "NumpadDecimal": // frame — restore the opening view
        case "Home": {
          const d = defaultViewRef.current;
          if (!d) return;
          e.preventDefault();
          applyView(d.pos.clone(), d.target.clone());
          break;
        }
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Blender's walk/fly shortcut, Shift+` over the hovered viewport, toggles fly.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Backquote" || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if (flyRef.current) {
        e.preventDefault();
        exitFly();
        return;
      }
      if (!hoverRef.current || modalOpenRef.current) return;
      if (heroBlocksKey()) return;
      e.preventDefault();
      enterFly();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enterFly, exitFly]);

  // Fly input, live only while flying. Keys are taken in the CAPTURE phase and
  // swallowed: the vote booth binds S/Space/etc. on window, and holding S to back
  // up must never skip a pair.
  useEffect(() => {
    if (!fly) return;
    const el = rendererRef.current?.domElement;
    if (!el) return;
    const keys = flyKeysRef.current;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        // Only reaches us without pointer lock (the browser eats Esc to release it).
        e.preventDefault();
        e.stopImmediatePropagation();
        exitFly();
        return;
      }
      if (e.ctrlKey || e.metaKey || !isFlyKey(e.code)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      keys.add(e.code);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!isFlyKey(e.code)) return;
      e.preventDefault(); // also stops Space "clicking" a focused button
      e.stopImmediatePropagation();
      keys.delete(e.code);
    };
    const onBlur = () => keys.clear();
    const onLockChange = () => {
      if (document.pointerLockElement === el) {
        flyLockedRef.current = true;
        setFlyLocked(true);
      } else if (flyLockedRef.current) {
        exitFly(); // Esc released the lock → leave fly
      }
    };
    // Chrome occasionally reports a huge movement spike right after locking.
    const clampDelta = (v: number) => Math.max(-150, Math.min(150, v));
    const onMove = (e: MouseEvent) => {
      if (!flyLockedRef.current && !flyDragRef.current) return;
      const cam = cameraRef.current;
      if (!cam) return;
      cam.quaternion.copy(lookRotation(cam.quaternion, clampDelta(e.movementX), clampDelta(e.movementY)));
      flyDirtyRef.current = true;
    };
    const onDown = (e: MouseEvent) => {
      if (flyLockedRef.current) {
        // Blender walk mode: a click confirms the new view and leaves.
        e.preventDefault();
        exitFly();
      } else if (e.button === 0 && e.target === el) {
        flyDragRef.current = true;
      }
    };
    const onUp = () => {
      flyDragRef.current = false;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setFlyScale((s) => scaleSpeed(s, e.deltaY));
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    document.addEventListener("pointerlockchange", onLockChange);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("mouseup", onUp);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("pointerlockchange", onLockChange);
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("mouseup", onUp);
      el.removeEventListener("wheel", onWheel);
      keys.clear();
      setFlyLocked(false);
    };
  }, [fly, exitFly]);

  // Docked inspector geometry: a side panel when the pane is wide enough to keep a useful 3D view beside it, else a sheet under the view.
  const texSheet = paneWidth > 0 && paneWidth < TEX_SIDE_MIN_PANE;
  const texSideWidth = Math.round(Math.min(TEX_SIDE_MAX, Math.max(TEX_SIDE_MIN, paneWidth * 0.4)));
  useEffect(() => {
    insetRef.current = texOpen && !texSheet ? { right: texSideWidth } : { right: 0 };
    refitRef.current();
  }, [texOpen, texSheet, texSideWidth]);
  const closeTextures = useCallback(() => {
    setTexOpen(false);
    texButtonRef.current?.focus({ preventScroll: true });
  }, []);

  const inspector = texOpen ? (
    <TextureInspector
      entries={textures}
      state={status === "error" || stage === "full-failed" ? "failed" : textures ? "ready" : "loading"}
      layout={texSheet ? "sheet" : "side"}
      sideWidth={texSideWidth}
      anonymous={blindLabels}
      onClose={closeTextures}
    />
  ) : null;

  const viewer = (
    <div
      className="viewer"
      data-tools={tools ? "open" : undefined}
      ref={mountRef}
      // Full-scene-ready signal for automation (clip pipeline, QA): "proxy" while the
      // preview is up, "full" once the real scene replaced it. Never capture before "full".
      data-scene-stage={status === "error" ? "error" : stage}
      onMouseEnter={() => {
        hoverRef.current = true;
      }}
      onMouseLeave={() => {
        hoverRef.current = false;
      }}
      onPointerMove={(e) => {
        const rect = mountRef.current?.getBoundingClientRect();
        if (rect) pointerRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      }}
      onPointerDown={(e) => {
        const target = e.target as HTMLElement;
        if (pie && !target.closest(".pie") && !target.closest(".viewer-menu-button")) closePie();
      }}
    >
      <span className="vp-tag">
        {fromCamera ? "Camera Persp — contestant's camera" : `User Persp — ${label} (auto-framed)`}
        {lightCount > 0 && <> · lights: {lightCount} (model&#39;s)</>}
      </span>
      {/* Orbit render as a picture-in-picture panel: only when an orbit exists,
          top-left below the provenance tag, clear of the top-right controls. Native
          `controls` supply the standard 2D controls incl. fullscreen. */}
      {orbitSrc && (
        <div className="vp-pip">
          <span className="vp-pip-lbl">360&deg; ORBIT</span>
          <video
            ref={orbitSyncRef}
            className="vp-pip-video"
            src={orbitSrc}
            controls
            autoPlay={autoplay}
            loop
            muted
            playsInline
          />
        </div>
      )}
      {fly ? (
        <>
          <span className="vp-crosshair" aria-hidden="true" />
          <span className="vp-axis vp-fly-help">
            FLY · mouse look{flyLocked ? "" : " (drag)"} · WASD move · E/Q up/down · Shift fast · Alt slow ·
            wheel speed ×{flyScale.toFixed(flyScale < 1 ? 2 : 1)} · click/Esc exit
          </span>
        </>
      ) : (
        <span className="vp-axis">z ↑ · orbit/zoom/pan · shift+` fly · Z tap shading / hold all views · numpad 1/3/7/0 · . frame</span>
      )}
      {stats && !fly && <span className="vp-stats">{formatStats(stats)}</span>}
      {mode === "preview" && <span className="vp-note">viewer lighting — not scene lighting</span>}
      <div className="viewer-controls" ref={chromeRef}>
        <ViewerToolsToggle open={tools} onToggle={() => setTools((t) => !t)} />
        <div className="viewer-settings" role="group" aria-label="Viewport settings">
          <div className="viewer-shade" role="group" aria-label="Viewport shading">
            {SHADING_MODES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={mode === item.id ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
                onClick={() => setMode(item.id)}
                aria-pressed={mode === item.id}
                title={`${item.label} shading`}
              >
                {item.label}
              </button>
            ))}
          </div>
          {/* The legacy bake is offered only where the file exists; a run without one has just RAW, so no choice to show. */}
          {previewSrc && (
            <div className="viewer-source" role="group" aria-label="Scene artifact">
              {(["baked", "raw"] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  className={source === item ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
                  onClick={() => setSource(item)}
                  aria-pressed={source === item}
                  title={item === "baked" ? "Legacy baked material preview (not the exported GLB)" : "Original exported GLB"}
                >
                  {item === "baked" ? "BAKED (legacy)" : "RAW"}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className={wire ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
            onClick={() => {
              const next = !wire;
              setWire(next);
              writeWirePref(next);
            }}
            aria-pressed={wire}
            title={
              mode === "wire"
                ? "Wireframe overlay (WIRE view already shows only edges; the overlay shows again on SCENE / PREVIEW / SOLID)"
                : "Wireframe overlay: draw the mesh edges on top of the current view"
            }
          >
            <ToggleIcon on={wire} />
            WIREFRAME
          </button>
          {hasBones && (
            <button
              type="button"
              className={bones ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
              onClick={() => {
                const next = !bones;
                setBones(next);
                writeBonesPref(next);
              }}
              aria-pressed={bones}
              title="Bones: draw the skeleton on top of the model, following the animation"
            >
              <ToggleIcon on={bones} />
              BONES
            </button>
          )}
          <button
            type="button"
            ref={texButtonRef}
            className={texOpen ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
            onClick={() => setTexOpen((open) => !open)}
            aria-pressed={texOpen}
            title="Texture inspector: the 2D images inside this GLB, where each is used, zoomed and by channel"
            data-testid="textures-button"
          >
            TEXTURES{textures && textures.length > 0 ? ` ${textures.length}` : ""}
          </button>
          <button
            type="button"
            className={ground ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
            onClick={() => setGround((current) => !current)}
            aria-pressed={ground}
            title="Ground plane + grid"
          >
            <ToggleIcon on={ground} />
            GROUND
          </button>
          {lightCount > 0 && (
            <button
              type="button"
              className={gizmos ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
              onClick={() => setGizmos((current) => !current)}
              aria-pressed={gizmos}
              title="Model light gizmos"
            >
              <ToggleIcon on={gizmos} />
              GIZMOS
            </button>
          )}
          <button
            type="button"
            className={auto ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
            onClick={() => setAuto((current) => !current)}
            aria-pressed={auto}
            title="Auto-rotate (pauses on interaction, resumes after idle)"
          >
            <ToggleIcon on={auto} />
            ROTATE
          </button>
          <button
            type="button"
            data-keys="true"
            className={fly ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
            onClick={(e) => {
              e.currentTarget.blur(); // Space while flying must not re-click this
              if (fly) exitFly();
              else enterFly();
            }}
            aria-pressed={fly}
            disabled={status !== "ready"}
            title="First-person fly (Shift+`): mouse look, WASD move, E/Q up/down, Shift fast, wheel speed, click/Esc exit"
          >
            <ToggleIcon on={fly} />
            FLY
          </button>
        </div>
        <button
          className={pie ? "viewer-menu-button viewer-toggle bl-btn on" : "viewer-menu-button viewer-toggle bl-btn"}
          onClick={() => {
            if (pie) {
              closePie();
              return;
            }
            const mount = mountRef.current;
            if (!mount) return;
            setPie({ x: mount.clientWidth / 2, y: mount.clientHeight / 2 });
            setPieSel(null);
            setPieVector({ x: 0, y: 0 });
          }}
          aria-expanded={Boolean(pie)}
          aria-label="Viewport pie menu"
          title="Viewport pie (Z)"
        >
          Z VIEW
        </button>
        {!inModal && !embed && (
          <button
            className="viewer-toggle bl-btn"
            onClick={() => openScene({ src, previewSrc, label, orbitSrc, heroCameraSrc, initialMode: mode, initialSource: source, initialWire: wire, blindLabels })}
            aria-label="Open fullscreen 3D"
            title="Fullscreen 3D viewport"
          >
            &#9974;
          </button>
        )}
        {playback && <AnimationBar playback={playback} onUserAction={onAnimationAction} />}
      </div>
      {texOpen && !texSheet && inspector}
      {pie && (
        <div className="pie" style={{ left: pie.x, top: pie.y }} role="menu" aria-label="Viewport views">
          <span
            className="pie-guide"
            style={{
              width: Math.hypot(pieVector.x, pieVector.y),
              transform: `rotate(${Math.atan2(pieVector.y, pieVector.x)}rad)`,
            }}
            aria-hidden="true"
          />
          <div className="pie-hub" />
          {PIE_ITEMS.map((it) => (
            <button
              key={it.action}
              type="button"
              role="menuitem"
              className={`pie-wedge pie-${it.dir}${isShadingAction(it.action) ? " primary" : " secondary"}${pieSel === it.action ? " selected" : ""}${pieActionActive(it.action) ? " active" : ""}`}
              disabled={!pieActionAvailable(it.action)}
              aria-label={`${it.label}${pieActionValue(it.action) ? `: ${pieActionValue(it.action)}` : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                zHeldRef.current = false;
                applyPieAction(it.action);
                closePie();
              }}
            >
              <span>{it.label}</span>
              {isToggleAction(it.action) ? (
                <small className="pie-toggle-value">
                  <ToggleIcon on={pieActionActive(it.action)} />
                  {pieActionValue(it.action)}
                </small>
              ) : (
                pieActionValue(it.action) && <small>{pieActionValue(it.action)}</small>
              )}
            </button>
          ))}
        </div>
      )}
      {status === "loading" && <ViewerLoading progress={progress} />}
      {status === "ready" && stage === "proxy" && (
        <div className="viewer-refine" role="status" aria-live="polite">
          LOADING FULL SCENE{progress !== null ? ` ${Math.round(progress * 100)}%` : "..."}
          <span className="viewer-refine-bar" aria-hidden="true">
            <i style={{ width: `${Math.round((progress ?? 0) * 100)}%` }} />
          </span>
        </div>
      )}
      {stage === "full-failed" && <div className="viewer-refine err">FULL SCENE UNAVAILABLE</div>}
      {status === "error" && <div className="viewer-msg err">GLB unavailable</div>}
    </div>
  );
  // A narrow pane gets the inspector below the viewer, in the page's flow: it pushes the content down and never overlays or resizes the 3D view.
  return texOpen && texSheet ? (
    <>
      {viewer}
      {inspector}
    </>
  ) : (
    viewer
  );
}
