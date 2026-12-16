// User intent: an AUTO view mode that opens on the 2D hero and crossfades to the live 3D once the
// FULL scene is ready (never the proxy), without ever yanking the view from a user who is interacting,
// and without letting one blind vote side "arrive" before the other. Pure logic lives here so it is testable.
export type ViewChoice = "auto" | "both" | "3d" | "2d" | "splat";
export type DefaultView = "2d" | "3d";
/** The three concrete layouts a slot can render. */
export type ViewLayout = "both" | "3d" | "2d" | "splat";

export const VIEW_CHOICES: readonly ViewChoice[] = ["auto", "both", "3d", "2d", "splat"];
/** The view choice used to be remembered across runs under this key; it no longer is, and old values are cleared once on load. */
const LEGACY_VIEW_STORAGE_KEY = "bench:view-mode";

export function parseViewChoice(v: string | null | undefined): ViewChoice | null {
  const s = (v ?? "").trim().toLowerCase();
  return (VIEW_CHOICES as readonly string[]).includes(s) ? (s as ViewChoice) : null;
}

/** A view choice belongs to the run or page it was made on: the URL's ?view= (one run or compare page) or else AUTO. */
export function resolveViewChoice(param: string | null | undefined): ViewChoice {
  return parseViewChoice(param) ?? "auto";
}

/** Drops the choice an older version remembered across runs, so an old "splat" stops sticking. */
export function clearLegacyStoredView(): void {
  try {
    window.localStorage.removeItem(LEGACY_VIEW_STORAGE_KEY);
  } catch {
    /* blocked storage: nothing was remembered anyway */
  }
}

/** What a task file can declare: a Blender scene (judged in the scene, splat first) or a game-ready exported GLB. */
export type FileDeliverable = "scene" | "glb";
/** What a task hands in: a file's declaration, or "video" for a generated animate variant (judged as video, no static splat). */
export type Deliverable = FileDeliverable | "video";
export const DELIVERABLES: readonly FileDeliverable[] = ["scene", "glb"];
/** Tasks that declare nothing deliver a scene. */
export const DEFAULT_DELIVERABLE: Deliverable = "scene";

export function parseDeliverable(v: string | null | undefined): FileDeliverable | null {
  const s = (v ?? "").replace(/\s+#.*$/, "").trim().toLowerCase();
  return (DELIVERABLES as readonly string[]).includes(s) ? (s as FileDeliverable) : null;
}

/** A task's deliverable: "video" for an animate variant, else scene unless it declares `glb`. */
export const taskDeliverable = (t: { declaredDeliverable?: FileDeliverable; variant?: string } | null | undefined): Deliverable =>
  t?.variant ? "video" : t?.declaredDeliverable ?? DEFAULT_DELIVERABLE;

/** The slice of a slot's artifacts the AUTO policy reads. */
export type SplatSlotFacts = { splatSrc?: string | null; splatAuto?: boolean };

/**
 * AUTO resolves to SPLAT when the task's deliverable is a Blender scene AND every slot on the page has a splat that is
 * finished with ok quality. One decision for the whole page, so both sides of a blind pair always show the same kind
 * of view (a model's splat existing or not must not show). A game-ready GLB task never does: its GLB is the product.
 */
export function autoUsesSplat(deliverable: Deliverable, slots: readonly SplatSlotFacts[]): boolean {
  return deliverable === "scene" && slots.length > 0
    && slots.every((s) => threeDMedium({ splatReady: !!s.splatSrc && s.splatAuto === true, hasGlb: false }) === "splat");
}

/**
 * AUTO resolves to the animation VIDEO (the 2D window on its VIDEO item) when every slot on the page has a rendered video:
 * a task that renders an animation is judged on motion, so the video beats the splat AND a game-ready GLB (user ruling
 * 2026-12-08: the revolver reload opens on its video, not its 3D scene). Like autoUsesSplat it is one decision for the
 * whole page, so both sides of a blind pair always show the same kind of view. SPLAT, 3D, HERO and ORBIT stay explicit choices.
 */
export type VideoSlotFacts = { videoSrc?: string | null };
export function autoUsesVideo(slots: readonly VideoSlotFacts[]): boolean {
  return slots.length > 0 && slots.every((s) => !!s.videoSrc);
}

/**
 * The 3D medium a scene-task run shows in a blind pair: its splat when that is finished with ok quality (any leftover
 * GLB is ignored), else its GLB, else none (2D only). The ONE rule behind both sides of the vote: pickPair deals two
 * scene-task runs together only when their media are equal, and the booth (autoUsesSplat -> RunSlot `splatViewport`)
 * shows the splat on both sides whenever the pair's medium is "splat", so a splat never meets a GLB.
 */
export type ThreeDMedium = "splat" | "glb" | "none";
export function threeDMedium(facts: { splatReady: boolean; hasGlb: boolean }): ThreeDMedium {
  return facts.splatReady ? "splat" : facts.hasGlb ? "glb" : "none";
}

/**
 * What a run of a task outputs, from its deliverable. The web mirror of harness/blenderbench/outputs.py (the one place
 * that decides it): a splat for every task with a scene, a GLB only for `deliverable: glb` tasks. Voting gates on the
 * splat for scene tasks; a glb task is judged on its GLB with the splat as an extra view and is never gated on it.
 * An animate variant ("video") outputs video and no static splat (the source run's splat shows the still scene), so it
 * is never gated on one; `splat4d` is the hook the 4D splat job flips on for it.
 * `capturesVideo` (taskCapturesVideo) marks a task that renders an authored animation (`capture: video`): it is judged on
 * that video, so like the variant it is never gated on a splat (ruled 2026-12-02), but unlike the variant it keeps its splat
 * as an extra view. Voting for any video task is therefore decided here, once.
 */
export function taskOutputs(deliverable: Deliverable, capturesVideo = false): { glb: boolean; splat: boolean; video: boolean; splat4d: boolean; gatesVoteOnSplat: boolean } {
  const glb = deliverable === "glb";
  const variant = deliverable === "video";
  const video = variant || capturesVideo;
  return { glb, splat: !variant, video, splat4d: variant, gatesVoteOnSplat: !glb && !video };
}

/**
 * Whether a task renders an authored animation, as the harness decides it (outputs.outputs_for): `capture: video`, or
 * `capture: geonodes` with an `animation:` header; the capture defaults from the category (animation -> video,
 * geonodes -> geonodes) when the file sets none. Pinned to the harness by __fixtures__/taskCapturesVideoCases.json.
 * A generated animate variant is not read here: its deliverable is "video" (taskDeliverable).
 */
export function taskCapturesVideo(t: { capture?: string; category?: string; extraHeaders?: Record<string, string> } | null | undefined): boolean {
  if (!t) return false;
  // Read a header as YAML does (the harness loads the file with it): a trailing " # note" and quotes go, but the case
  // stays, so `capture: Video` is NOT video on either side.
  const plain = (v: string | undefined) => (v ?? "").replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
  const category = plain(t.category);
  const capture = plain(t.capture) || (category === "animation" ? "video" : category === "geonodes" ? "geonodes" : "stills");
  return capture === "video" || (capture === "geonodes" && "animation" in (t.extraHeaders ?? {}));
}

/**
 * A video task (judged on its video, never held for a splat) deals only runs that HAVE their video. Otherwise AUTO would
 * fall back per slot and show video on one side and a splat or 2D render on the other, the unfair pair
 * pairsOnSharedMedium used to prevent. A glb task is judged on its GLB, so it is not held to this.
 */
export function votingNeedsVideo(deliverable: Deliverable, capturesVideo = false): boolean {
  return deliverable !== "glb" && taskOutputs(deliverable, capturesVideo).video;
}

/** A scene-task pair must show one shared 3D medium; a video task is judged on its video, so its pair does not. */
export function pairsOnSharedMedium(deliverable: Deliverable, capturesVideo = false): boolean {
  const o = taskOutputs(deliverable, capturesVideo);
  return o.splat && !o.glb && !o.video;
}

/**
 * The view AUTO falls back to when it opens neither the video nor the splat. A game-ready GLB task is judged on its GLB, so it opens
 * on the live 3D scene whatever default_view says (that header only tells scene tasks whether to open on the hero or the viewer).
 * The one place that rule lives: every page that resolves AUTO (run page, Eval Lab dialog, vote booth, compare) passes its task's
 * default view through here before handing it to autoResolved and to the slot.
 */
export function autoDefaultView(deliverable: Deliverable, defaultView: DefaultView): DefaultView {
  return deliverable === "glb" ? "3d" : defaultView;
}

/** What the AUTO button resolves to, for its label: the VIDEO, else the SPLAT, else the task's default view (2D when no slot has a GLB). */
export function autoResolved(autoSplat: boolean, defaultView: DefaultView, hasGlb: boolean, autoVideo = false): "video" | "splat" | DefaultView {
  if (autoVideo) return "video";
  if (autoSplat) return "splat";
  return hasGlb ? defaultView : "2d";
}

/**
 * AUTO shows the task's default view; an explicit choice is itself the layout. SPLAT is only a layout for a
 * slot that has a splat (a remembered or URL "splat" on a run without one shows the GLB). AUTO resolves to it only
 * through autoUsesSplat (RunSlot's `autoSplat`), never here: this maps a choice to the GLB-side layouts.
 */
export function layoutFor(choice: ViewChoice, defaultView: DefaultView, splatAvailable = false): ViewLayout {
  if (choice === "splat") return splatAvailable ? "splat" : "3d";
  return choice === "auto" ? defaultView : choice;
}

/**
 * What a pair of this deliverable renders in, whatever the voter stored: a video deliverable has no scene or splat on either
 * side, so it is always the 2D layout and the view bar is not offered. The stored choice is left alone for scene pairs.
 */
export function pairViewMode(deliverable: Deliverable, choice: ViewChoice, splatAvailable: boolean): ViewChoice {
  return deliverable === "video" ? "2d" : effectiveChoice(choice, splatAvailable);
}

/** The 3D/2D/BOTH view bar is for pairs that have a scene to switch to. */
export function offersViewBar(deliverable: Deliverable): boolean {
  return deliverable !== "video";
}

/** The choice a view-mode bar should show as pressed: a "splat" that this page cannot honour reads as 3D. */
export function effectiveChoice(choice: ViewChoice, splatAvailable: boolean): ViewChoice {
  return choice === "splat" && !splatAvailable ? "3d" : choice;
}

/**
 * This pane will not change any more: the full scene is on screen, the full download failed (proxy is all
 * there will be), or loading errored outright. Errored panes count so they can't hold the group forever.
 */
export function sceneSettled(stage: string, status: string): boolean {
  return status === "error" || stage === "full" || stage === "full-failed";
}

export type AutoGate = "hold" | "release" | "cancelled";

/**
 * Whether the 2D hero overlay may crossfade away. Every slot of the group must be settled, so in a
 * blind vote neither side reveals first; a user interaction cancels it for good.
 */
export function autoGate(ready: readonly boolean[], cancelled: boolean): AutoGate {
  if (cancelled) return "cancelled";
  return ready.length > 0 && ready.every(Boolean) ? "release" : "hold";
}
