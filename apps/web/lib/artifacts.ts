import type { RunSummary } from "./runsData";
import type { SplatRunRow } from "./splatReleaseShared";
import { repairedAssetUrl } from "./runRepair";
import { withSceneKeys, type SceneKeys } from "./sceneLoadPlan";
import { preferredSceneSource, type SceneSource } from "./sceneSource";
import type { Deliverable } from "./autoView";

/** Pure URL builders for a run's served artifacts (renders + GLB scene). */

export function renderUrl(runId: string, file: string): string {
  return `/api/renders/${encodeURIComponent(runId)}/${encodeURIComponent(file)}`;
}

/**
 * URL for a transcript screenshot sidecar. `ref` is the transcript's
 * `image_ref` (e.g. `screenshots/<name>.png`); only its basename is served, so
 * the route's own guard is what actually constrains it.
 */
export function screenshotUrl(runId: string, ref: string): string {
  const file = ref.split("/").pop() ?? ref;
  return `/api/screenshots/${encodeURIComponent(runId)}/${encodeURIComponent(file)}`;
}

export function sceneUrl(runId: string, source: "raw" | "preview" = "raw", keys: SceneKeys = {}): string {
  const base = `/api/scene/${encodeURIComponent(runId)}`;
  return withSceneKeys(source === "preview" ? `${base}?source=preview` : base, source, keys);
}

export function lightingUrl(runId: string): string {
  return `/api/lighting/${encodeURIComponent(runId)}`;
}

export function heroCameraUrl(runId: string): string {
  return `/api/camera/${encodeURIComponent(runId)}`;
}

/** Base URL of a run's splat tree (`/lod/lod-meta.json`, `/views.json`, `/sky_equirect.png` hang off it). */
export function splatUrl(runId: string): string {
  return `/api/splat/${encodeURIComponent(runId)}`;
}

/**
 * Where keyed splat files are fetched from: BENCH_ASSET_ORIGIN (the CDN host, e.g. https://cdn.example.com), or "" for
 * this site. Read at request time on the server; the client bundle never sees it and falls back to "".
 */
export function assetOrigin(): string {
  const raw = (typeof process !== "undefined" ? process.env.BENCH_ASSET_ORIGIN : undefined)?.trim() ?? "";
  return /^https?:\/\/[^/\s?#]+\/?$/.test(raw) ? raw.replace(/\/$/, "") : "";
}

/** The viewer's splat base: content-keyed (cacheable for a year, by a CDN too) when the key is known, else the plain route. */
export function keyedSplatUrl(runId: string, key: string | null | undefined): string {
  return key ? `${assetOrigin()}${splatUrl(runId)}/k/${key}` : splatUrl(runId);
}

export type RunArtifacts = {
  glbSrc: string | null;
  /** Legacy material-preview bake (BAKED (legacy) in the viewer); the raw glbSrc is what a viewer opens on. */
  previewGlbSrc: string | null;
  /** Which GLB the viewer opens on (lib/sceneSource preferredSceneSource); absent = RAW. */
  preferredSource?: SceneSource;
  renderUrl: string | null;
  frames: string[];
  /** Animation video URL (`/api/renders/<run>/<file>`) or null for still runs. */
  videoSrc: string | null;
  /**
   * Orbit turntable video URL (`/api/renders/<run>/<file>`) or null. A DISTINCT
   * artifact from `videoSrc` (authored animation) — never the same URL.
   */
  orbitVideoSrc: string | null;
  /** The .mp4 twins of the two videos above (null/absent = not made yet; the download buttons say so). */
  videoMp4Src?: string | null;
  orbitVideoMp4Src?: string | null;
  /** Lighting-rig sidecar URL (`/api/lighting/<run>`) or null when absent. */
  lightingSrc: string | null;
  /** Hero camera sidecar URL (`/api/camera/<run>`) or null/absent. */
  heroCameraSrc?: string | null;
  /** Splat base URL (`/api/splat/<run>`) when the run has a streamed LOD, else null/absent. */
  splatSrc?: string | null;
  /** The splat is finished with ok quality: AUTO may open on it (lib/autoView autoUsesSplat). */
  splatAuto?: boolean;
  /**
   * Route base to watch (a HEAD of its lod entry) for a splat that does not exist YET, so a run page left open can
   * offer SPLAT when the runner's job lands. Null when the run has a splat already or cannot get one.
   */
  splatWatchSrc?: string | null;
  /** Inline LQIP data: URI of the hero render (the SPLAT view's poster); null until the server has encoded it. */
  posterLqip?: string | null;
  cameraSource: "model" | "auto" | null;
};

/** The splat fields of a slot's artifacts: the served base URL only when the LOD exists here, AUTO only for an ok-quality splat. */
export function splatFacts(runId: string, hasSplat: boolean, auto: boolean, key?: string | null): { splatSrc: string | null; splatAuto: boolean } {
  return { splatSrc: hasSplat ? keyedSplatUrl(runId, key) : null, splatAuto: auto };
}

/**
 * The same fields from the Eval Lab's splat feed row: a splat that finished on a remote runner and has not synced here has no
 * local /api/splat tree (stages.lod false), so it is not offered.
 */
export function rowSplatFacts(row: Pick<SplatRunRow, "id" | "stages" | "autoReady"> | undefined): { splatSrc: string | null; splatAuto: boolean } {
  return row ? splatFacts(row.id, !!row.stages.lod, row.autoReady === true) : { splatSrc: null, splatAuto: false };
}

export function runArtifacts(run: RunSummary, opts: { watchSplat?: boolean; deliverable?: Deliverable } = {}): RunArtifacts {
  const asset = (url: string | null) => repairedAssetUrl(url, run.repair);
  return {
    glbSrc: asset(run.hasGlb ? sceneUrl(run.id, "raw", run.sceneKeys) : null),
    previewGlbSrc: asset(run.hasPreviewGlb ? sceneUrl(run.id, "preview", run.sceneKeys) : null),
    preferredSource: preferredSceneSource(opts.deliverable, { hasPreview: !!run.hasPreviewGlb, hasSplat: !!run.hasSplat }),
    renderUrl: asset(run.renderFiles[0] ? renderUrl(run.id, run.renderFiles[0]) : null),
    frames: run.renderFiles.map((f) => asset(renderUrl(run.id, f))!),
    videoSrc: asset(run.video ? renderUrl(run.id, run.video) : null),
    orbitVideoSrc: asset(run.orbitVideo ? renderUrl(run.id, run.orbitVideo) : null),
    videoMp4Src: asset(run.videoMp4 ? renderUrl(run.id, run.videoMp4) : null),
    orbitVideoMp4Src: asset(run.orbitVideoMp4 ? renderUrl(run.id, run.orbitVideoMp4) : null),
    lightingSrc: asset(run.hasLighting ? lightingUrl(run.id) : null),
    heroCameraSrc: asset(run.hasHeroCamera ? heroCameraUrl(run.id) : null),
    ...splatFacts(run.id, !!run.hasSplat, run.splatAuto === true, run.hasSplat ? run.splatKey : null),
    splatWatchSrc: opts.watchSplat && !run.hasSplat && run.status === "ok" ? splatUrl(run.id) : null,
    cameraSource: run.cameraSource,
  };
}
