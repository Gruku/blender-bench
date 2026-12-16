// User intent: the operator marks a splat view that looks bad ("weak view": the corgi seen from behind) and the next
// Increase fidelity plans extra cameras around it. This is the pure half: the viewer's camera (Y-up, engine frame) to an anchor
// in Blender world coordinates (Z-up) and back, the saved list's calls, and the one-line texts, so the panels stay thin views.
import * as THREE from "three";
import { heroNav, type NavState } from "./splatNav";
import { rotateByQuat, yUpToZUp, zUpToYUp, type V3 } from "./splatView";
import { runnerPath } from "./evalWorkspace";

/** A marked view as the runner keeps it (harness splat_anchors.py): Blender world, Z-up. fov_deg is the horizontal FOV of the
 * square frame the viewer showed (the viewport's shorter side), the way the training views are described. */
export type Anchor = { id: string; position: V3; target: V3; fov_deg: number; note: string; created_at?: string; applied_at?: string };

/** The viewer's camera as the engine reports it (Y-up world; fovY in degrees; aspect = viewport width / height). */
export type CameraShot = { pos: V3; quat: [number, number, number, number]; dist: number; fovY: number; aspect: number };

export const MAX_ANCHORS = 12;
export const FOV_RANGE: [number, number] = [15, 110];

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
const round = (v: number, places = 5) => Math.round(v * 10 ** places) / 10 ** places + 0; // "+ 0": -0 becomes 0
const r3 = (v: V3): V3 => [round(v[0]), round(v[1]), round(v[2])];

/** The horizontal FOV of the largest square the viewport shows (what a training view of this camera would cover). */
export function squareFovDeg(fovYDeg: number, aspect: number): number {
  const a = Number.isFinite(aspect) && aspect > 0 ? Math.min(aspect, 1) : 1;
  const fov = deg(2 * Math.atan(Math.tan(rad(fovYDeg) / 2) * a));
  return round(Math.min(Math.max(fov, FOV_RANGE[0]), FOV_RANGE[1]), 3);
}

/** What the viewer shows now as an anchor (without id and time: the runner makes them). The target is on the view ray at
 * the pivot distance, so a later "go to" orbits where the operator was orbiting. */
export function anchorFromShot(shot: CameraShot, note = ""): Omit<Anchor, "id" | "created_at"> {
  const fwd = rotateByQuat(shot.quat, [0, 0, -1]);
  const targetY: V3 = [shot.pos[0] + fwd[0] * shot.dist, shot.pos[1] + fwd[1] * shot.dist, shot.pos[2] + fwd[2] * shot.dist];
  return {
    position: r3(yUpToZUp(shot.pos)),
    target: r3(yUpToZUp(targetY)),
    fov_deg: squareFovDeg(shot.fovY, shot.aspect),
    note: note.trim().slice(0, 200),
  };
}

/** The viewer camera that shows an anchor (no roll, world up): a NavState for the engine's setNav. */
export function navFromAnchor(anchor: Pick<Anchor, "position" | "target">): NavState {
  const pos = zUpToYUp(anchor.position);
  const tgt = zUpToYUp(anchor.target);
  const eye = new THREE.Vector3(...pos);
  const m = new THREE.Matrix4().lookAt(eye, new THREE.Vector3(...tgt), new THREE.Vector3(0, 1, 0));
  const q = new THREE.Quaternion().setFromRotationMatrix(m);
  return heroNav(pos, [q.x, q.y, q.z, q.w], Math.max(eye.distanceTo(new THREE.Vector3(...tgt)), 1e-3));
}

/** An upgrade already planned cameras for it: kept (GO TO still works) but not planned again until re-armed. */
export const isApplied = (a: Pick<Anchor, "applied_at">) => !!a.applied_at;

/** "Mark weak view" is offered while there is room for another. */
export const canMark = (anchors: readonly Anchor[]) => anchors.length < MAX_ANCHORS;

/** The saved anchors as the job's `anchors` param: the ones not applied yet (the runner validates them again). */
export function jobAnchors(anchors: readonly Anchor[]): Omit<Anchor, "created_at" | "applied_at">[] {
  return anchors.filter((a) => !isApplied(a)).map(({ id, position, target, fov_deg, note }) => ({ id, position, target, fov_deg, note }));
}

/** "Weak view 2 · back of the dog" / "Weak view 2". */
export const anchorLabel = (anchors: readonly Anchor[], id: string): string => {
  const i = anchors.findIndex((a) => a.id === id);
  const a = anchors[i];
  return `Weak view ${i + 1}${a?.note ? ` · ${a.note}` : ""}`;
};

/** How far the marked camera stands from what it looks at, in scene units, for the list ("4.0 m out"). */
export function anchorDistance(a: Pick<Anchor, "position" | "target">): number {
  return Math.hypot(a.position[0] - a.target[0], a.position[1] - a.target[1], a.position[2] - a.target[2]);
}

// --- calls (through the runner proxy, so the list lives where the run's splat is) -----------------------------------

type AnchorsReply = { anchors?: Anchor[]; error?: string };

async function call(path: string, runnerId: string | null, init?: RequestInit): Promise<Anchor[]> {
  const response = await fetch(runnerPath(path, runnerId), {
    ...init,
    cache: "no-store",
    headers: init?.body ? { "content-type": "application/json" } : undefined,
  });
  const body = (await response.json().catch(() => null)) as AnchorsReply | null;
  if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
  return body?.anchors ?? [];
}

const base = (run: string) => `api/splat-anchors/${encodeURIComponent(run)}`;

export const listAnchors = (run: string, runnerId: string | null) => call(base(run), runnerId);
export const addAnchor = (run: string, runnerId: string | null, anchor: Omit<Anchor, "id" | "created_at">) =>
  call(base(run), runnerId, { method: "POST", body: JSON.stringify(anchor) });
export const removeAnchor = (run: string, runnerId: string | null, id: string) =>
  call(`${base(run)}/${encodeURIComponent(id)}`, runnerId, { method: "DELETE" });
/** Plan cameras for an applied anchor again. */
export const rearmAnchor = (run: string, runnerId: string | null, id: string) =>
  call(`${base(run)}/${encodeURIComponent(id)}/rearm`, runnerId, { method: "POST" });

// --- the viewer's list and the Increase fidelity dialog show the same anchors: one change event --------------------

export const ANCHORS_EVENT = "bb-splat-anchors";
export type AnchorsChange = { run: string; anchors: Anchor[] };

export function announceAnchors(run: string, anchors: Anchor[]): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<AnchorsChange>(ANCHORS_EVENT, { detail: { run, anchors } }));
}

/** Subscribe to changes of one run's anchors; returns the unsubscribe. */
export function onAnchors(run: string, fn: (anchors: Anchor[]) => void): () => void {
  const handler = (e: Event) => {
    const d = (e as CustomEvent<AnchorsChange>).detail;
    if (d?.run === run) fn(d.anchors);
  };
  window.addEventListener(ANCHORS_EVENT, handler);
  return () => window.removeEventListener(ANCHORS_EVENT, handler);
}

/** One row of an upgrade's report: "Weak view 1 · back: 24.0 -> 27.5 dB (+3.5)". */
export type AnchorResult = { id: string; note?: string; views?: number | null; before_psnr?: number | null; after_psnr?: number | null; delta_db?: number | null; error?: string };

export function anchorResultLine(r: AnchorResult, index: number): string {
  const name = `Weak view ${index + 1}${r.note ? ` · ${r.note}` : ""}`;
  const cams = r.views ? `${r.views} cameras around it` : "";
  if (r.before_psnr == null || r.after_psnr == null) return `${name}: ${cams || "planned"}${r.error ? " (before / after not measured)" : ""}`;
  const d = r.delta_db ?? r.after_psnr - r.before_psnr;
  return `${name}: ${r.before_psnr.toFixed(1)} → ${r.after_psnr.toFixed(1)} dB (${d >= 0 ? "+" : ""}${d.toFixed(1)})${cams ? ` · ${cams}` : ""}`;
}
