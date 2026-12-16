// User intent: exported GLBs carry animation clips and the user wants to play them in the 3D preview.
// This is the three-free half: how clips are grouped into choices, how the timeline advances and how
// time reads on screen, kept testable apart from the AnimationMixer wrapper (lib/glbPlayback).

/** One glTF clip as the viewer needs it: its name, length and what it animates ("node.property" keys, see clipTargets). */
export type ClipInfo = { name: string; duration: number; targets: string[] };

/** One thing the clip picker can select: a single clip, or every clip together (ALL). */
export type ClipOption = {
  id: string;
  /** Stable across scenes (unlike the index in `id`): "all", or the clip's name. Used to carry a choice over a scene swap. */
  key: string;
  label: string;
  /** Hover text: the full clip name(s). */
  title: string;
  /** Timeline length in seconds: the longest selected clip. */
  duration: number;
  /** Indices into the clip list that play together under this option. */
  clips: number[];
};

export type ClipPlan = {
  options: ClipOption[];
  defaultId: string;
  /** True when the clips animate disjoint nodes, i.e. they are parts of one animation (ALL is the default). */
  parallel: boolean;
};

export const ALL_CLIP_ID = "all";

const TRACK_RE = /^(.+?)\.(position|quaternion|scale|rotation|morphTargetInfluences|visible)(\[.*\])?$/;

/** The node a three.js track name addresses ("Cube.001.position" -> "Cube.001"). */
export function trackNode(trackName: string): string {
  const m = TRACK_RE.exec(trackName);
  if (m) return m[1];
  const dot = trackName.lastIndexOf(".");
  return dot > 0 ? trackName.slice(0, dot) : trackName;
}

/**
 * What a track drives: its node AND the property group ("Cube.position", "Body.morphTargetInfluences").
 * Per property, not per node, because Blender writes an object's transform action and its shape-key action
 * as two clips on the same mesh: they do not fight, so they are parts of one animation.
 */
export function trackTarget(trackName: string): string {
  const m = TRACK_RE.exec(trackName);
  return m ? `${m[1]}.${m[2]}` : trackName;
}

export function clipTargets(trackNames: string[]): string[] {
  return [...new Set(trackNames.map(trackTarget))];
}

/** Blender names auto-created actions "<Thing>Action[.001]"; the suffix says nothing to a viewer. */
export function clipLabel(name: string, index: number): string {
  const trimmed = name.replace(/Action(\.\d+)?$/, "").replace(/[\s._-]+$/, "").trim();
  return trimmed || name.trim() || `Clip ${index + 1}`;
}

function disjoint(clips: ClipInfo[]): boolean {
  const seen = new Set<string>();
  for (const c of clips) {
    for (const t of c.targets) {
      if (seen.has(t)) return false;
    }
    for (const t of c.targets) seen.add(t);
  }
  return true;
}

/**
 * Turn the file's clips into picker options. Blender's glTF exporter writes one clip per action:
 * a scene whose objects each carry their own action yields many clips on disjoint nodes (the engine's
 * two spools, a rain field) that must run TOGETHER, while a rig with idle/run/attack yields clips on the
 * SAME nodes that are alternatives. Disjoint targets -> ALL first and default; overlapping -> one at a time.
 */
export function planClips(clips: ClipInfo[]): ClipPlan | null {
  if (clips.length === 0) return null;
  const single = clips.map((c, i): ClipOption => ({
    id: `clip:${i}`,
    key: `name:${c.name}`,
    label: clipLabel(c.name, i),
    title: c.name || `Clip ${i + 1}`,
    duration: Math.max(0, c.duration),
    clips: [i],
  }));
  if (clips.length === 1) return { options: single, defaultId: single[0].id, parallel: false };
  const parallel = disjoint(clips);
  if (!parallel) return { options: single, defaultId: single[0].id, parallel: false };
  const all: ClipOption = {
    id: ALL_CLIP_ID,
    key: ALL_CLIP_ID,
    label: "ALL",
    title: `All ${clips.length} clips together`,
    duration: Math.max(...single.map((o) => o.duration)),
    clips: clips.map((_, i) => i),
  };
  return { options: [all, ...single], defaultId: ALL_CLIP_ID, parallel: true };
}

/** The option a carried-over choice key names in THIS plan, or null (the choice then falls back to the plan's default). */
export function findByKey(plan: ClipPlan, key: string | null | undefined): ClipOption | null {
  if (!key) return null;
  return plan.options.find((o) => o.key === key) ?? null;
}

/** The wanted option if this plan has it, else the plan's default (a swapped-in scene may lack a clip). */
export function resolveOption(plan: ClipPlan, wantedId: string | null | undefined): ClipOption {
  return plan.options.find((o) => o.id === wantedId) ?? plan.options.find((o) => o.id === plan.defaultId) ?? plan.options[0];
}

/**
 * Move the timeline by dt. Looping wraps; otherwise it stops on the last frame and reports `ended`.
 * A zero-length timeline never moves.
 */
export function advanceTime(time: number, dt: number, duration: number, loop: boolean): { time: number; ended: boolean } {
  if (!(duration > 0)) return { time: 0, ended: false };
  const next = time + dt;
  if (next < duration) return { time: Math.max(0, next), ended: false };
  if (loop) return { time: next % duration, ended: false };
  return { time: duration, ended: true };
}

/** Clamp a scrub/seek value into the timeline. */
export function clampTime(time: number, duration: number): number {
  if (!(duration > 0) || !Number.isFinite(time)) return 0;
  return Math.min(Math.max(time, 0), duration);
}

/** A clip shorter than the timeline holds its last frame while the longer ones finish. */
export function clipLocalTime(time: number, clipDuration: number): number {
  return Math.min(Math.max(time, 0), Math.max(clipDuration, 0));
}

/** "0:03.2" - minutes, seconds and tenths. */
export function formatClock(seconds: number): string {
  const s = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tenths = Math.floor(s * 10 + 1e-6);
  const m = Math.floor(tenths / 600);
  const rest = tenths - m * 600;
  const sec = Math.floor(rest / 10);
  return `${m}:${String(sec).padStart(2, "0")}.${rest % 10}`;
}

/** How many option buttons fit before the picker should fold into a select. */
export const MAX_CLIP_BUTTONS = 5;
