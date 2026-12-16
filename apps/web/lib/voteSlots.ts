import "server-only";
import type { RunSummary } from "./runsData";
import type { VotePair } from "./pairing";
import type { PairData, SlotData } from "@/components/VotePanel";
import { mintToken } from "./voteTokens";
import { withBlindAdvert } from "./sceneLoadPlan";
import { lensForTokens } from "./dimensions";
import type { BenchTask } from "./promptCompose";
import { referenceUrls } from "./taskReferences";
import { isAnimatedTask, taskKinds } from "./taskKinds";
import { taskDeliverable, type Deliverable } from "./autoView";
import { preferredSceneSource } from "./sceneSource";
import { peekRunPosterLqip } from "./runPoster";
import { pairAspect } from "./heroAspect";
import { assetOrigin } from "./artifacts";
import { blindSplatId } from "./splatKey";
/**
 * Build blind /vote slot data. All asset URLs go through token routes so the DOM
 * never carries a run id (which embeds the model slug). Each slot mints its own
 * token; the vote API resolves them back to run ids server-side.
 */

function voteAssetUrl(token: string, file: string): string {
  return `/api/vote-asset/${token}/${encodeURIComponent(file)}`;
}

function voteSceneUrl(token: string, source: "raw" | "preview" = "raw"): string {
  const base = `/api/vote-scene/${token}`;
  // Blind: advertise companions with a constant, never with content-derived keys.
  return withBlindAdvert(source === "preview" ? `${base}?source=preview` : base);
}

function voteCameraUrl(token: string): string {
  return `/api/vote-camera/${token}`;
}

/**
 * The booth's splat base. With BENCH_ASSET_SECRET set: a secret-keyed id that is stable per splat (so the CDN and the
 * browser cache it) yet shares nothing with the public URL; otherwise the per-pair token, never cached.
 */
function voteSplatUrl(token: string, run: RunSummary): string {
  const id = blindSplatId(run.id, run.splatKey ?? null);
  return id ? `${assetOrigin()}/api/vote-splat/${id}` : `/api/vote-splat/${token}`;
}

/**
 * The still of the scene an animated version was made from, for the "Scene before animation" strip. Blind like every asset:
 * it goes through its own token route, so the DOM never carries the source run id. null = the source (or its render) is no
 * longer available; absent on a normal run, where there is no strip.
 */
function sourceStillOf(source: RunSummary | null): { url: string } | null {
  const file = source?.renderFiles[0];
  return source && file ? { url: voteAssetUrl(mintToken(source.id), file) } : null;
}

function slotData(run: RunSummary, deliverable: Deliverable, sourceOf?: (run: RunSummary) => RunSummary | null): SlotData {
  const token = mintToken(run.id);
  // A glb task is judged on its RAW export, so neither side is offered (or opens on) the legacy bake. A legacy scene
  // run keeps it as its fallback view only while it has no splat (lib/sceneSource preferredSceneSource).
  const legacyBake = deliverable === "scene" && run.hasPreviewGlb;
  return {
    token,
    glbSrc: run.hasGlb ? voteSceneUrl(token) : null,
    previewGlbSrc: legacyBake ? voteSceneUrl(token, "preview") : null,
    preferredSource: preferredSceneSource(deliverable, { hasPreview: !!legacyBake, hasSplat: !!run.hasSplat }),
    renderUrl: run.renderFiles[0] ? voteAssetUrl(token, run.renderFiles[0]) : null,
    frames: run.renderFiles.map((f) => voteAssetUrl(token, f)),
    videoSrc: run.video ? voteAssetUrl(token, run.video) : null,
    // Distinct blind route from the authored animation — the basename is the
    // fixed "orbit.webm", so the DOM never carries the run id or model slug.
    orbitVideoSrc: run.orbitVideo ? voteAssetUrl(token, run.orbitVideo) : null,
    heroCameraSrc: run.hasHeroCamera ? voteCameraUrl(token) : null,
    splatSrc: run.hasSplat ? voteSplatUrl(token, run) : null,
    splatAuto: run.splatAuto === true,
    posterLqip: peekRunPosterLqip(run),
    cameraSource: run.cameraSource,
    ...(run.variant && sourceOf ? { sourceStill: sourceStillOf(sourceOf(run)) } : {}),
  };
}

export function buildVotePair(
  pair: VotePair,
  prompt: string = "",
  task: BenchTask | null = null,
  /** The run an animated version was made from (active or archived), or null when it is gone. */
  sourceOf?: (run: RunSummary) => RunSummary | null,
): PairData {
  const deliverable = taskDeliverable(task);
  const a = slotData(pair.a, deliverable, sourceOf);
  const b = slotData(pair.b, deliverable, sourceOf);
  return {
    task: pair.task,
    // Task-scoped and identical for both slots, so this is safe pre-reveal.
    prompt,
    // Task-scoped like the brief: reference URLs + type tags are identical for both slots.
    references: referenceUrls(task),
    kinds: taskKinds(task),
    animated: isAnimatedTask(task),
    // Task-scoped (same for both slots), so AUTO view resolves identically on both sides.
    defaultView: task?.defaultView ?? "3d",
    deliverable,
    // Shape of the renders, for the booth's width; same-task runs share it, so it says nothing per model.
    aspect: pairAspect([pair.a, pair.b]),
    a,
    b,
    isSideSwap: pair.isSideSwap,
    isRepeat: pair.isRepeat,
    // Server-decided lens (deterministic hash of the tokens) so the client never
    // rolls it during render — a Math.random here would mismatch on hydration.
    lens: lensForTokens(a.token, b.token),
  };
}
