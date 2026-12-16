// User intent: when several 3D viewers sit side by side, the user wants to set a
// viewport up ONCE. Settings (shading, source, toggles) mirror across panes by
// default; moving in 3D space only mirrors when explicitly asked for, because the
// models are framed differently and forced camera sync would fight the user.
// Kept free of React/three so the fan-out and echo rules stay testable.

import type { ShadingMode } from "./sceneShading";
import type { SceneSource } from "./sceneSource";

/** The non-spatial viewer state — what SETTINGS sync mirrors. */
export type ViewerSettings = {
  mode: ShadingMode;
  source: SceneSource;
  ground: boolean;
  gizmos: boolean;
  auto: boolean;
  /** Wireframe overlay on top of the shaded modes (independent of `mode`). */
  wire: boolean;
};

/**
 * A camera pose expressed RELATIVE to the viewer's own auto-framing, never in
 * world units. Two contestants model at wildly different scales and origins, so
 * mirroring absolute positions would throw one pane into empty space. Angles
 * transfer verbatim; distances travel as multiples of each viewer's own framing
 * distance, so "zoomed in twice as far as default" means the same thing in both.
 */
export type OrbitPose = {
  /** Radians around the vertical axis. */
  azimuth: number;
  /** Radians from +Y down; clamped by OrbitControls' own polar limits on apply. */
  polar: number;
  /** Camera→target distance as a multiple of the viewer's framing distance. */
  radiusRatio: number;
  /** Orbit target offset from the framing centre, in framing-distance multiples. */
  targetOffset: { x: number; y: number; z: number };
};

export type SettingsListener = (settings: ViewerSettings) => void;
export type PoseListener = (pose: OrbitPose) => void;

/**
 * Animation transport (play/pause, loop, timeline position). Deliberately NOT part of ViewerSettings: a
 * pane that mounts into a running group must stay paused at frame 0 rather than start moving, and
 * the time moves every frame while the settings only change on a click.
 */
export type PlaybackMessage = { playing: boolean; loop: boolean; time: number };
export type PlaybackListener = (message: PlaybackMessage) => void;

type Member = {
  onSettings: SettingsListener;
  onPose: PoseListener;
  /** Optional: a pane without animation controls simply never hears playback. */
  onPlayback?: PlaybackListener;
};

/**
 * Fan-out hub for a group of viewers. Each viewer keeps owning its own state and
 * merely publishes to / receives from this bus, which is what lets sync be
 * switched off without the panes collapsing onto one shared object.
 *
 * Echo control is by SENDER IDENTITY: a publisher is never called back with its
 * own message, so there is no A→B→A loop to damp. Callers additionally gate pose
 * publishing to real user interaction (see SceneViewer), which keeps an idle
 * auto-rotating pane from broadcasting every frame.
 */
/**
 * What a pane is showing right now: where the camera is (relative to that pane's
 * own framing) and which settings are applied. Read on demand — the clip exporter
 * asks for it at export time so a clip can reproduce the view the user set up.
 * `pose` is null before the GLB has loaded and framing exists.
 */
export type ViewSnapshot = { pose: OrbitPose | null; settings: ViewerSettings };

export class ViewerSync {
  private members = new Map<string, Member>();
  /**
   * Live-view readers keyed by a caller-supplied, stable key (the contestant
   * slug), NOT by the internal member id. The exporter needs to ask for "what is
   * model X's pane showing", which the opaque per-instance id cannot answer.
   */
  private views = new Map<string, () => ViewSnapshot | null>();
  private settingsOn: boolean;
  private cameraOn: boolean;
  /** Last settings seen, so a viewer mounting into an established group adopts them. */
  private lastSettings: ViewerSettings | null = null;

  constructor(opts?: { settings?: boolean; camera?: boolean }) {
    // Settings mirror by default; moving in 3D space does not. Deliberate: the
    // user asked for exactly this split.
    this.settingsOn = opts?.settings ?? true;
    this.cameraOn = opts?.camera ?? false;
  }

  join(id: string, member: Member): () => void {
    this.members.set(id, member);
    return () => {
      this.members.delete(id);
    };
  }

  /**
   * Register a reader for this pane's live view. Separate from join() because the
   * two have different lifetimes and different keys: sync membership is per viewer
   * instance, while a view is looked up by the model it shows.
   */
  registerView(key: string, read: () => ViewSnapshot | null): () => void {
    this.views.set(key, read);
    return () => {
      // Only drop it if we are still the registered reader — a remount can
      // register the replacement before the old instance's cleanup runs.
      if (this.views.get(key) === read) this.views.delete(key);
    };
  }

  /** What a given pane is showing right now, or null if it is gone/not ready. */
  readView(key: string): ViewSnapshot | null {
    return this.views.get(key)?.() ?? null;
  }

  get settingsEnabled(): boolean {
    return this.settingsOn;
  }

  get cameraEnabled(): boolean {
    return this.cameraOn;
  }

  /**
   * Turning settings sync ON re-converges the group on the last settings the bus
   * saw, rather than waiting for the next change — otherwise the toggle reads as
   * broken until the user happens to touch a setting. Panes that diverged while
   * sync was off snap back together at the moment it is switched on.
   */
  setSettingsEnabled(on: boolean): void {
    this.settingsOn = on;
    if (!on || !this.lastSettings) return;
    for (const m of this.members.values()) m.onSettings(this.lastSettings);
  }

  setCameraEnabled(on: boolean): void {
    this.cameraOn = on;
  }

  /** Record + fan out one viewer's settings to every OTHER member. */
  publishSettings(from: string, settings: ViewerSettings): void {
    this.lastSettings = settings;
    if (!this.settingsOn) return;
    for (const [id, m] of this.members) {
      if (id === from) continue;
      m.onSettings(settings);
    }
  }

  /**
   * Fan out one viewer's play/pause/loop/scrub to every OTHER member. It follows the SETTINGS toggle
   * (one switch for "my panes act together"); only user actions are published, never the ticking clock,
   * so two panes cannot drive each other around a loop.
   */
  publishPlayback(from: string, message: PlaybackMessage): void {
    if (!this.settingsOn) return;
    for (const [id, m] of this.members) {
      if (id === from) continue;
      m.onPlayback?.(message);
    }
  }

  /** Fan out one viewer's camera pose to every OTHER member. */
  publishPose(from: string, pose: OrbitPose): void {
    if (!this.cameraOn) return;
    for (const [id, m] of this.members) {
      if (id === from) continue;
      m.onPose(pose);
    }
  }

  /** Settings a newly-mounted viewer should adopt, or null if it is the first in. */
  currentSettings(): ViewerSettings | null {
    return this.settingsOn ? this.lastSettings : null;
  }

  get size(): number {
    return this.members.size;
  }
}

/**
 * Narrow incoming settings to what THIS viewer can actually honour. A pane whose
 * run has no baked GLB cannot go BAKED, and one whose GLB exported no lights has
 * no gizmos to show — mirroring those verbatim would leave a pane claiming a
 * state it isn't in.
 */
export function reconcileSettings(
  incoming: ViewerSettings,
  local: ViewerSettings,
  caps: { hasPreview: boolean; hasLights: boolean },
): ViewerSettings {
  return {
    mode: incoming.mode,
    source: caps.hasPreview ? incoming.source : local.source,
    ground: incoming.ground,
    gizmos: caps.hasLights ? incoming.gizmos : local.gizmos,
    auto: incoming.auto,
    wire: incoming.wire,
  };
}

export type Vec3 = { x: number; y: number; z: number };
/** A viewer's auto-framing: what its own pose is measured against. */
export type Framing = { center: Vec3; dist: number };

/**
 * Express a camera as a pose relative to `framing`. Spherical convention matches
 * three.js: polar measured from +Y, azimuth in the XZ plane from +Z toward +X.
 */
export function poseFromCamera(cameraPos: Vec3, target: Vec3, framing: Framing): OrbitPose | null {
  if (!(framing.dist > 0)) return null;
  const dx = cameraPos.x - target.x;
  const dy = cameraPos.y - target.y;
  const dz = cameraPos.z - target.z;
  const radius = Math.hypot(dx, dy, dz);
  if (radius === 0) return null;
  return {
    azimuth: Math.atan2(dx, dz),
    polar: Math.acos(Math.min(1, Math.max(-1, dy / radius))),
    radiusRatio: radius / framing.dist,
    targetOffset: {
      x: (target.x - framing.center.x) / framing.dist,
      y: (target.y - framing.center.y) / framing.dist,
      z: (target.z - framing.center.z) / framing.dist,
    },
  };
}

/**
 * Re-inflate a pose against a DIFFERENT viewer's framing — the inverse of
 * poseFromCamera. This is what lets one pane's movement mean the same thing in a
 * pane whose model sits elsewhere at another scale.
 */
export function cameraFromPose(pose: OrbitPose, framing: Framing): { position: Vec3; target: Vec3 } {
  const target = {
    x: framing.center.x + pose.targetOffset.x * framing.dist,
    y: framing.center.y + pose.targetOffset.y * framing.dist,
    z: framing.center.z + pose.targetOffset.z * framing.dist,
  };
  const radius = Math.max(pose.radiusRatio * framing.dist, 1e-6);
  const sinPolar = Math.sin(pose.polar);
  return {
    target,
    position: {
      x: target.x + radius * sinPolar * Math.sin(pose.azimuth),
      y: target.y + radius * Math.cos(pose.polar),
      z: target.z + radius * sinPolar * Math.cos(pose.azimuth),
    },
  };
}

export function settingsEqual(a: ViewerSettings, b: ViewerSettings): boolean {
  return (
    a.mode === b.mode &&
    a.source === b.source &&
    a.ground === b.ground &&
    a.gizmos === b.gizmos &&
    a.auto === b.auto &&
    a.wire === b.wire
  );
}

/**
 * Did this settings state come from the user, and so need broadcasting?
 *
 * Answered by comparing against the state we just ADOPTED from a sibling, rather
 * than by a "currently applying" boolean. A boolean has to be set at one site and
 * cleared at another, and the two only pair up if the adoption actually reaches
 * the DOM — which is not guaranteed (another effect can re-assert the old value
 * in the same flush, leaving nothing to clear the flag; the pane then goes
 * permanently mute). A value stamp cannot strand: if it never matches, it simply
 * never suppresses, so the worst case is one publish too many rather than
 * silence.
 */
export function isLocalChange(current: ViewerSettings, lastAdopted: ViewerSettings | null): boolean {
  return !lastAdopted || !settingsEqual(lastAdopted, current);
}
