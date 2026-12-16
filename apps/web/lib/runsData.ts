import { sceneKeysFor, type SceneKeys } from "./sceneVariants";
import { splatContentKey } from "./splatKey";
import { SPLAT_DIR, SPLAT_ENTRY, splatAutoReady } from "./splatContract";
import "server-only";
import { readRunRepair, type RunRepair } from "./runRepair";
import { productionCache } from "./productionCache";
import { resolveRunsDir } from "./runsDir";
import { parseRunId } from "./runId";
import { sourceStateOf, type SourceState } from "./variantRuns";
import { BLOCK_CAP, capBlock, capDisplayBlock, decodeToolResult, describeArguments, type DisplayBlock } from "./transcriptDisplay";
import { publicRedactionOn, redactForPublic, redactJsonForPublic, redactJsonValue, serverRedactTerms } from "./redact";
export { parseRunId, type ParsedRunId } from "./runId";
import fs from "node:fs";
import path from "node:path";
import { normalizeSlug } from "./contestantLabel";
import { deriveMode, type RunMode } from "./modes";
import { isProviderRoute, type ProviderRoute } from "./providerRoutes";

/**
 * Live loader for the harness `runs/` directory. Every function reads the
 * filesystem on demand so new benchmark runs appear on refresh with no rebuild.
 * A run dir may be mid-write while the bench is running: a missing or malformed
 * metrics.json yields status "unknown" and null numerics rather than a crash.
 */

const RENDER_EXT = /\.(png|jpe?g|webp)$/i;
const SERVABLE_NAME = /^[\w.-]+$/; // mirrors serveArtifact NAME_RE
const HERO_RE = /^hero\.(png|jpe?g|webp)$/i;

/**
 * Reserved directory for archived runs, living alongside active run dirs under
 * the runs root (`runs/_archive/<id>/`). Runs retired for a superseded prompt
 * version move here: preserved and browsable, but out of every aggregate over
 * the benchmark (ratings, voting, charts, spend). The name can never collide
 * with a run id — run ids always contain `__`, so parseRunId rejects "_archive".
 */
export const ARCHIVE_DIR = "_archive";

/** Marker the publish security gate leaves where transcript.jsonl would be. */
const WITHHELD_MARKER = "transcript.withheld";


export type TranscriptEvent = {
  ts: string;
  type: "user" | "assistant" | "tool_call" | "tool_result" | "image" | "status";
  name?: string;
  /** user/assistant text, capped at BLOCK_CAP; `textCut` = characters dropped. */
  text?: string;
  textCut?: number;
  /** tool_call arguments / tool_result output, decoded into readable blocks (each capped at BLOCK_CAP). */
  blocks?: DisplayBlock[];
  /** tool_result: error status or traceback. */
  isError?: boolean;
  tool?: string;
  status?: string;
  doneDeclared?: boolean;
};

export type RunSummary = {
  id: string;
  task: string;
  contestant: string;
  modelSlug: string;
  model: string | null;
  harness: string;
  mode: RunMode;
  round: number;
  stamp: string;
  status: string;
  doneDeclared: boolean;
  toolCalls: number | null;
  turns: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  /** metrics.json `provider_route`; null on runs recorded before the field existed. */
  providerRoute?: ProviderRoute | null;
  durationS: number | null;
  errors: string[];
  repair?: RunRepair;
  visionUsed: boolean;
  imagesDelivered: number | null;
  /** Reasoning effort from metrics.json `reasoning.effort`, or null. */
  reasoning: string | null;
  hasBlend: boolean;
  hasGlb: boolean;
  /** Separate presentation artifact with unsupported Blender materials baked. */
  hasPreviewGlb?: boolean;
  /** Content keys of the web/proxy GLB companions the manifest vouches for. */
  sceneKeys?: SceneKeys;
  /** True when a lighting.json rig sidecar sits next to scene.glb (glTF drops
   * area/world/emissive lights; the SCENE-LIGHTS viewer reads this instead). */
  hasLighting: boolean;
  /** True when renders/camera.json (the exact hero camera) exists. */
  hasHeroCamera?: boolean;
  /** True when splat/lod/lod-meta.json exists: the run can offer the SPLAT view. */
  hasSplat?: boolean;
  /** The splat is finished with ok quality (status.json): the only kind AUTO may open on. */
  splatAuto?: boolean;
  /** Content key of the served splat (lib/splatKey), for cacheable /k/<key>/ URLs; lazy, null without a splat. */
  splatKey?: string | null;
  /** Hero-render camera provenance from renders/capture_result.json, or null. */
  cameraSource: "model" | "auto" | null;
  /**
   * True when the harness flagged the hero render as near-uniform
   * (`capture.hero_blank`) — a flat/black frame with nothing to judge. A model
   * can fail this way and still be status "ok" (e.g. its script raised after
   * scene setup), so voting eligibility must check it separately.
   */
  heroBlank: boolean;
  /** Object count from `capture.scene_stats.objects`; null when never recorded.
   * 0 means the capture ran and found an empty scene — distinct from null. */
  sceneObjects: number | null;
  renderFiles: string[];
  /**
   * Animation video basename (e.g. "animation.webm") when the run has a rendered
   * video artifact on disk, else null. A non-null value marks an animation run.
   */
  video: string | null;
  videoFps: number | null;
  videoFramesRendered: number | null;
  videoFramesExpected: number | null;
  /**
   * Orbit turntable video basename (e.g. "orbit.webm") when the run has a
   * bench-rendered orbit clip on disk, else null. A SEPARATE artifact from
   * `video` (authored animation): a run can have both, one, or neither, and the
   * two must never collapse into each other. Read from `capture.orbit.video`.
   */
  orbitVideo: string | null;
  /** The .mp4 twin of `video` (same name, .mp4) when it exists on disk and is not empty; absent/null = not made yet. */
  videoMp4?: string | null;
  /** The .mp4 twin of `orbitVideo`, same rule. */
  orbitVideoMp4?: string | null;
  /**
   * Environment provenance (web-launch-020). All optional — old metrics.json
   * files predate these fields and yield null, so every reader is null-safe.
   * `blenderVersion`: bpy.app.version_string of the Blender that ran it.
   * `startedAt`/`finishedAt`: ISO-8601 UTC run bounds from the harness driver.
   * `mcpAddonVersion`: vendored blender-mcp addon bl_info version (agentic only).
   * `mcpServerVersion`: MCP server's self-reported version (agentic only).
   */
  blenderVersion: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  mcpAddonVersion: string | null;
  mcpServerVersion: string | null;
  /**
   * System-prompt provenance — WHICH prompt this run was given. Sourced from
   * metrics.json, deliberately NOT from the transcript: the prompt text can be
   * withheld or missing, but a published run must still be able to say which
   * prompt version it ran. This is the benchmark's control, so it survives the
   * loss of the transcript that carried the text.
   *
   * `categorySystemPrompt*` is null for tasks with no category overlay — the
   * common case. Old metrics.json predates all of these → null throughout.
   */
  systemPromptId: string | null;
  systemPromptVersion: string | null;
  harnessPromptVersion: string | null;
  categorySystemPromptId: string | null;
  categorySystemPromptVersion: string | null;
  /** Task prompt body version used for this run; legacy metrics imply v1. */
  promptVersion: string;
  /**
   * Raw `prompt_version` exactly as recorded — null when the run predates the
   * field. `promptVersion` above defaults these to "v1", which erases the
   * difference between "ran v1" and "never recorded it"; drift detection needs
   * that difference to report `unknown` rather than claiming a version.
   */
  promptVersionRecorded: string | null;
  /**
   * Prompt blocks composed into this run's task prompt, or null when the run
   * predates the field. `null` and `[]` are distinct: `[]` means the run
   * composed no blocks, `null` means it never said.
   */
  promptBlocks: Array<{ id: string; version: string }> | null;
  /**
   * Archive stamp from metrics.json `archived`, or null for an active run. Set
   * for runs retired off the leaderboard/voting (superseded prompt version):
   * `reason` is the human-readable cause, `at` the ISO-8601 archive time. The
   * stamp travels with the run wherever it is copied, so it is authoritative
   * regardless of on-disk location.
   */
  archived: { reason: string; at: string } | null;
  /**
   * Animated-version provenance from metrics.json `variant` (the run animated another run's scene); null/absent for a
   * normal run. The task id of such a run is `<base>~animate`.
   */
  variant?: RunVariant | null;
  /**
   * `capture.no_motion`: true only when the harness proved nothing but a camera moved. null = unknown (never excludes,
   * never proves motion); voting skips a run only on `=== true`.
   */
  noMotion?: boolean | null;
};

/** The metrics.json `variant` block of an animated-version run, read defensively. */
export type RunVariant = {
  kind: string;
  baseTask: string;
  sourceRunId: string;
  /** sha256 of the source scene.blend this animation started from. */
  sourceSceneSha256: string | null;
  /** When the source run finished at the time it was animated; compared with the source's current finish time. */
  sourceFinishedAt: string | null;
  templateVersion: string | null;
  hint: string | null;
};

export type AggregateRow = {
  contestant: string;
  harness: string;
  runs: number;
  doneRate: number;
  /** Fraction of runs that finished ok (status "ok", which folds in
   * budget-exhausted-but-produced-a-scene). Distinct from doneRate, which is
   * self-declared DONE only. */
  completionRate: number;
  /** Count of runs with status "ok" (numerator of completionRate). */
  completed: number;
  avgCost: number | null;
  avgCalls: number | null;
  avgDurationS: number | null;
};

export type AggregateTotals = {
  contestants: number;
  tasks: number;
  runs: number;
  votes: number;
  /** Sum of every reported run cost; null when no run reports cost data. */
  totalCostUsd: number | null;
};

export type Aggregate = {
  rows: AggregateRow[];
  totals: AggregateTotals;
};

/** Per-block size cap is BLOCK_CAP (transcriptDisplay): blocks collapse on the page instead of being cut short. */

/** Resolve the runs directory: env override, else repo-root `runs/`. */
export function runsDir(): string {
  return resolveRunsDir();
}


/**
 * Contestant identity from a classic 5-segment id's parts: strip the OpenRouter
 * provider prefix from the model slug, pair it with the harness, and normalize
 * to the canonical `<harness>/<model>` form (raw dropped).
 *
 * The harness is known here (it is a distinct id segment), so pass it FIRST to
 * normalizeSlug — its harness-first default then keeps an unrecognized harness
 * (e.g. `manual-e2e`) in the harness position instead of flipping it into the
 * model slot.
 */
export function slugToContestant(modelSlug: string, harness: string): string {
  const model = modelSlug.replace(/^(anthropic|openai)-/, "");
  return normalizeSlug(`${harness}/${model}`);
}

/**
 * Best-effort normalization of a FLATTENED run-dir slug (dashes for slashes) when
 * no metrics.json is present to give the real slug. Dashes are ambiguous with the
 * model's own dashes, so we only peel off recognizable affixes: a trailing
 * `-think-<level>`, a leading known harness, or a trailing `-<harness>` (legacy
 * `<model>-<harness>` order); anything else is treated as a bare model on `raw`.
 */
export function normalizeDashedSlug(dashed: string): string {
  let s = dashed;
  let think = "";
  const tm = /-(think-[a-z0-9]+)$/i.exec(s);
  if (tm) {
    think = tm[1];
    s = s.slice(0, s.length - tm[0].length);
  }
  // Longest harness names first so `claude-code` wins over any `code` fragment.
  const harnesses = ["claude-code", "opencode"];
  for (const h of harnesses) {
    if (s.startsWith(h + "-")) {
      return normalizeSlug([h, s.slice(h.length + 1), think].filter(Boolean).join("/"));
    }
  }
  for (const h of [...harnesses, "raw"]) {
    if (s.endsWith("-" + h)) {
      return normalizeSlug([s.slice(0, s.length - h.length - 1), h, think].filter(Boolean).join("/"));
    }
  }
  return normalizeSlug([s, think].filter(Boolean).join("/"));
}

function toNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function toStr(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

/**
 * Read the `archived` stamp defensively: a well-formed `{reason, at}` object or
 * null. Either field missing/mistyped → null (treated as not archived) rather
 * than a partial object, so a hand-edited metrics.json can never half-archive a
 * run in the UI.
 */
function readArchived(m: Record<string, unknown> | null): { reason: string; at: string } | null {
  const a = m && typeof m.archived === "object" && m.archived !== null ? (m.archived as Record<string, unknown>) : null;
  if (!a) return null;
  const reason = a.reason;
  const at = a.at;
  if (typeof reason !== "string" || typeof at !== "string") return null;
  return { reason, at };
}

function readMetrics(dir: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(path.join(dir, "metrics.json"), "utf8");
    const parsed = JSON.parse(raw);
    // Error tracebacks and the resume host land on public pages: same redaction as the publish gate.
    return parsed && typeof parsed === "object" ? redactJsonForPublic(parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function listRenderFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(path.join(dir, "renders"))
      // Only names the render route will serve (a model can save "The Red
      // Finch.png"), and hero.* first: renderFiles[0] is treated as the hero
      // everywhere, and an extra model-authored render can sort ahead of it.
      .filter((f) => RENDER_EXT.test(f) && SERVABLE_NAME.test(f))
      .sort((a, b) => Number(HERO_RE.test(b)) - Number(HERO_RE.test(a)) || (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

/**
 * Read the animation-video fields from `metrics.json`'s `capture` dict. A run is
 * an animation run only when `capture.video` is a non-empty path AND that file
 * actually exists under the run's `renders/` dir; `video` is the served basename.
 */
function readVideo(m: Record<string, unknown> | null, dir: string): {
  video: string | null;
  videoFps: number | null;
  videoFramesRendered: number | null;
  videoFramesExpected: number | null;
  videoMp4: string | null;
} {
  const capture = m && typeof m.capture === "object" ? (m.capture as Record<string, unknown>) : null;
  const raw = capture && typeof capture.video === "string" ? capture.video : null;
  let video: string | null = null;
  if (raw) {
    const base = path.basename(raw);
    if (base && fs.existsSync(path.join(dir, "renders", base))) video = base;
  }
  return {
    video,
    videoMp4: mp4Twin(dir, video),
    videoFps: toNum(capture?.video_fps),
    videoFramesRendered: toNum(capture?.video_frames_rendered),
    videoFramesExpected: toNum(capture?.video_frames_expected),
  };
}

const SAFE_BASENAME_RE = /^[\w.-]+$/;

/**
 * The .mp4 twin of a published .webm (same name, .mp4, written by the harness / `bench video-mp4`): its basename
 * when that file exists and is not empty, else null so no download button points at a missing file.
 */
function mp4Twin(dir: string, webm: string | null): string | null {
  if (!webm || !/\.webm$/i.test(webm)) return null;
  const twin = webm.replace(/\.webm$/i, ".mp4");
  try {
    return fs.statSync(path.join(dir, "renders", twin)).size > 0 ? twin : null;
  } catch {
    return null;
  }
}

function readOrbit(m: Record<string, unknown> | null, dir: string): { orbitVideo: string | null; orbitVideoMp4: string | null } {
  const orbitVideo = readOrbitVideo(m, dir);
  return { orbitVideo, orbitVideoMp4: mp4Twin(dir, orbitVideo) };
}

/**
 * Read the orbit turntable video basename from `metrics.json`'s nested
 * `capture.orbit` dict — a DIFFERENT artifact from `capture.video` (authored
 * animation), so it lives in its own field and never overwrites `video`.
 *
 * Returns the served basename only when `capture.orbit.video` is a non-empty
 * string, its basename is a safe filename token (mirrors the serving route's
 * whitelist), AND that file actually exists under the run's `renders/` dir.
 * Every gate is null-safe: legacy metrics with no `orbit` key yield null.
 */
function readOrbitVideo(m: Record<string, unknown> | null, dir: string): string | null {
  const capture =
    m && typeof m.capture === "object" && m.capture !== null ? (m.capture as Record<string, unknown>) : null;
  const orbit =
    capture && typeof capture.orbit === "object" && capture.orbit !== null
      ? (capture.orbit as Record<string, unknown>)
      : null;
  const raw = orbit && typeof orbit.video === "string" ? orbit.video : null;
  if (!raw) return null;
  const base = path.basename(raw);
  if (!base || !SAFE_BASENAME_RE.test(base)) return null;
  if (!fs.existsSync(path.join(dir, "renders", base))) return null;
  return base;
}

/** A run's summary with its lazy scene manifest read attached (each caller gets its own object). */
function withSceneKeys(base: RunSummary, dir: string): RunSummary {
  const summary = { ...base };
  // Lazy: manifest read + 3 stats per run would tax every full scan (listRuns), and
  // only pages that build scene URLs ever read it. The splat key likewise (it hashes lod-meta.json).
  const lazy = <K extends "sceneKeys" | "splatKey">(name: K, compute: () => RunSummary[K]) =>
    Object.defineProperty(summary, name, {
      get() {
        const v = compute();
        Object.defineProperty(this, name, { value: v, enumerable: true, configurable: true });
        return v;
      },
      enumerable: true,
      configurable: true,
    });
  lazy("sceneKeys", () => sceneKeysFor(dir));
  lazy("splatKey", () => splatContentKey(path.join(dir, SPLAT_DIR)));
  return summary;
}

/**
 * Cheap change stamp for one run folder: the stats of every file and folder buildSummary reads, so a
 * summary is rebuilt exactly when one of them changes. Adding or removing a top-level artifact changes
 * the folder's own mtime; files rewritten in place are stamped one by one.
 */
function runStamp(dir: string): string {
  let stamp = "";
  for (const rel of RUN_STAMP_PATHS) {
    const st = fs.statSync(rel ? path.join(dir, rel) : dir, { throwIfNoEntry: false });
    stamp += st ? `${st.mtimeMs}:${st.size};` : "-;";
  }
  return stamp;
}
const RUN_STAMP_PATHS = [
  "", "metrics.json", "renders", path.join("renders", "capture_result.json"),
  SPLAT_DIR, path.join(SPLAT_DIR, "status.json"), path.join(SPLAT_DIR, ...SPLAT_ENTRY.split("/")),
];

/**
 * Per-run summaries remembered across scans, keyed by scan root then run id. A full scan used to
 * re-read ~15 files per run (≈1 s for 385 runs, synchronously on the server's event loop, stalling every
 * other request); with the memo an unchanged run costs seven stats.
 */
const summaryMemo = new Map<string, Map<string, { stamp: string; base: RunSummary | null }>>();

function memoSummary(memo: Map<string, { stamp: string; base: RunSummary | null }>, next: typeof memo, id: string, dir: string): RunSummary | null {
  let stamp: string;
  try {
    stamp = runStamp(dir);
  } catch {
    return buildSummary(id, dir);
  }
  let entry = memo.get(id);
  if (!entry || entry.stamp !== stamp) entry = { stamp, base: buildSummaryBase(id, dir) };
  next.set(id, entry);
  return entry.base ? withSceneKeys(entry.base, dir) : null;
}

function buildSummary(id: string, dir: string): RunSummary | null {
  const base = buildSummaryBase(id, dir);
  return base ? withSceneKeys(base, dir) : null;
}

/** Everything but the lazy scene keys, read from the run folder. */
function buildSummaryBase(id: string, dir: string): RunSummary | null {
  const parsed = parseRunId(id);
  if (!parsed) return null;

  const m = readMetrics(dir);

  // Contestant authority order: metrics.json `slug` → classic 5-seg id parse
  // (strip provider + append harness) → flattened 4-seg slug. Every branch is
  // normalized to the canonical `<harness>/<model>` identity so old artifacts on
  // disk merge with new ones without any rewrite.
  let contestant: string;
  if (typeof m?.slug === "string" && m.slug) {
    contestant = normalizeSlug(m.slug);
  } else if (parsed.classic) {
    contestant = slugToContestant(parsed.modelSlug, parsed.harness);
  } else {
    contestant = normalizeDashedSlug(parsed.modelSlug);
  }

  const reasoning = m?.reasoning;
  const reasoningEffort =
    reasoning && typeof reasoning === "object" && typeof (reasoning as { effort?: unknown }).effort === "string"
      ? (reasoning as { effort: string }).effort
      : null;
  const harness = typeof m?.harness === "string" ? (m.harness as string) : parsed.harness;

  return {
    id,
    task: typeof m?.task === "string" ? (m.task as string) : parsed.task,
    contestant,
    modelSlug: parsed.modelSlug,
    model: typeof m?.model === "string" ? (m.model as string) : null,
    harness,
    mode: deriveMode(m?.mode, harness),
    round: parsed.round,
    stamp: parsed.stamp,
    status: typeof m?.status === "string" ? (m.status as string) : "unknown",
    doneDeclared: m?.done_declared === true,
    toolCalls: toNum(m?.tool_calls),
    turns: toNum(m?.turns),
    tokensIn: toNum(m?.tokens_in),
    tokensOut: toNum(m?.tokens_out),
    costUsd: toNum(m?.cost_usd),
    providerRoute: isProviderRoute(m?.provider_route) ? m.provider_route : null,
    durationS: toNum(m?.duration_s),
    errors: Array.isArray(m?.errors) ? (m.errors as unknown[]).map(String) : [],
    repair: readRunRepair(m?.manual_repair),
    visionUsed: m?.vision_used === true,
    imagesDelivered: toNum(m?.images_delivered),
    reasoning: reasoningEffort,
    hasBlend: fs.existsSync(path.join(dir, "scene.blend")),
    hasGlb: fs.existsSync(path.join(dir, "scene.glb")),
    hasPreviewGlb: fs.existsSync(path.join(dir, "scene.preview.glb")),
    hasLighting: fs.existsSync(path.join(dir, "lighting.json")),
    hasHeroCamera: fs.existsSync(path.join(dir, "renders", "camera.json")),
    hasSplat: fs.existsSync(path.join(dir, SPLAT_DIR, ...SPLAT_ENTRY.split("/"))),
    splatAuto: readSplatAuto(dir),
    cameraSource: readCameraSource(dir),
    ...readCaptureQuality(m),
    renderFiles: listRenderFiles(dir),
    ...readVideo(m, dir),
    ...readOrbit(m, dir),
    blenderVersion: toStr(m?.blender_version),
    startedAt: toStr(m?.started_at),
    finishedAt: toStr(m?.finished_at),
    mcpAddonVersion: toStr(m?.mcp_addon_version),
    mcpServerVersion: toStr(m?.mcp_server_version),
    systemPromptId: toStr(m?.system_prompt_id),
    systemPromptVersion: toStr(m?.system_prompt_version),
    harnessPromptVersion: toStr(m?.harness_prompt_version),
    categorySystemPromptId: toStr(m?.category_system_prompt_id),
    categorySystemPromptVersion: toStr(m?.category_system_prompt_version),
    promptVersion: toStr(m?.prompt_version) ?? "v1",
    promptVersionRecorded: toStr(m?.prompt_version),
    promptBlocks: readPromptBlocks(m?.prompt_blocks),
    archived: readArchived(m),
    variant: readVariant(m),
    noMotion: readNoMotion(m),
  };
}

/**
 * Read `prompt_blocks` defensively: null when absent, and malformed entries are
 * dropped rather than trusted. A half-read block list would silently corrupt the
 * drift comparison, so only well-formed `{id, version}` pairs survive.
 */
function readPromptBlocks(raw: unknown): Array<{ id: string; version: string }> | null {
  if (!Array.isArray(raw)) return null;
  const blocks: Array<{ id: string; version: string }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { id, version } = entry as { id?: unknown; version?: unknown };
    if (typeof id === "string" && id && typeof version === "string" && version) {
      blocks.push({ id, version });
    }
  }
  return blocks;
}

/**
 * Read the capture-quality signals voting eligibility depends on: the harness's
 * blank-hero verdict and the captured object count. Legacy metrics that predate
 * these fields parse as `heroBlank: false` / `sceneObjects: null` — absence of
 * evidence never disqualifies an old run.
 */
function readCaptureQuality(m: Record<string, unknown> | null): {
  heroBlank: boolean;
  sceneObjects: number | null;
} {
  const capture =
    m && typeof m.capture === "object" && m.capture !== null ? (m.capture as Record<string, unknown>) : null;
  const stats =
    capture && typeof capture.scene_stats === "object" && capture.scene_stats !== null
      ? (capture.scene_stats as Record<string, unknown>)
      : null;
  return {
    heroBlank: capture?.hero_blank === true,
    sceneObjects: toNum(stats?.objects),
  };
}

/** metrics.json `variant`: null for a normal run, and for a malformed block (no source run id means nothing to link). */
function readVariant(m: Record<string, unknown> | null): RunVariant | null {
  const v = m && typeof m.variant === "object" && m.variant !== null ? (m.variant as Record<string, unknown>) : null;
  const sourceRunId = toStr(v?.source_run_id);
  const kind = toStr(v?.kind);
  const baseTask = toStr(v?.base_task);
  if (!v || !sourceRunId || !kind || !baseTask) return null;
  return {
    kind,
    baseTask,
    sourceRunId,
    sourceSceneSha256: toStr(v.source_scene_sha256),
    sourceFinishedAt: toStr(v.source_finished_at),
    templateVersion: toStr(v.template_version),
    hint: toStr(v.hint),
  };
}

/** `capture.no_motion` as recorded: only a real boolean counts, anything else is "unknown". */
function readNoMotion(m: Record<string, unknown> | null): boolean | null {
  const capture = m && typeof m.capture === "object" && m.capture !== null ? (m.capture as Record<string, unknown>) : null;
  return typeof capture?.no_motion === "boolean" ? capture.no_motion : null;
}

/**
 * Read hero-render camera provenance from `renders/capture_result.json`.
 * The harness writes `"model"` (contestant's camera) or `"fallback"` (bench
 * auto-framed); both map to the web's `"model"`/`"auto"` vocabulary.
 */
/** splat/status.json says the job finished with an ok verdict (AUTO may then open the SPLAT view). */
function readSplatAuto(dir: string): boolean {
  try {
    return splatAutoReady(JSON.parse(fs.readFileSync(path.join(dir, SPLAT_DIR, "status.json"), "utf8")));
  } catch {
    return false;
  }
}

function readCameraSource(dir: string): "model" | "auto" | null {
  try {
    const raw = fs.readFileSync(path.join(dir, "renders", "capture_result.json"), "utf8");
    const cam = (JSON.parse(raw) as { camera?: unknown })?.camera;
    if (cam === "model") return "model";
    if (cam === "auto" || cam === "fallback") return "auto";
    return null;
  } catch {
    return null;
  }
}

function scanRunDir(root: string): RunSummary[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const key = path.resolve(root);
  const memo = summaryMemo.get(key) ?? new Map();
  const next: typeof memo = new Map();
  const summaries: RunSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const summary = memoSummary(memo, next, entry.name, path.join(root, entry.name));
    if (summary) summaries.push(summary);
  }
  summaryMemo.set(key, next); // runs that vanished drop out of the memo
  summaries.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
  return summaries;
}

/**
 * The ACTIVE run pool, newest-first. Archived runs are excluded two ways: they
 * live under `runs/_archive/` (a nested dir the top-level scan never descends
 * into, and whose name parseRunId rejects), and any run still carrying an
 * `archived` stamp in the active dir is filtered out as a backstop. Every
 * aggregate over the benchmark reads this set, so archived runs never reach
 * ratings, voting, charts, or spend.
 */
// A full scan reads every run folder (seconds on a cold or busy disk), so it must not
// repeat every 5 s of idle: whoever arrived next paid it as page latency.
const cachedRuns = productionCache<RunSummary[]>(60_000);
export function listRuns(root: string = runsDir()): RunSummary[] {
  return cachedRuns(path.resolve(root), () => scanRunDir(root).filter((r) => !r.archived));
}

/** The archived runs under `runs/_archive/`, newest-first. Empty when the
 *  archive dir is absent. Tolerates minimal metrics (aborted archived runs). */
export function listArchivedRuns(root: string = runsDir()): RunSummary[] {
  return scanRunDir(path.join(root, ARCHIVE_DIR));
}

/**
 * Resolve a run id to its on-disk directory — active pool first, then the
 * archive — with containment enforced. Returns null when the id is malformed,
 * would escape the runs root, or names no existing run directory. The single
 * resolver every artifact/transcript route shares so archived runs render fully
 * (hero, 3D viewer, transcript) without each route re-deriving the lookup.
 */
export function resolveRunDir(id: string, root: string = runsDir()): string | null {
  if (!parseRunId(id)) return null;
  const base = path.resolve(root);
  for (const dir of [path.resolve(base, id), path.resolve(base, ARCHIVE_DIR, id)]) {
    if (!dir.startsWith(base + path.sep)) continue;
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // not here; try the next candidate
    }
  }
  return null;
}

function cappedText(text: string): { text: string; textCut?: number } {
  const c = capBlock(text, BLOCK_CAP);
  return c.cut > 0 ? { text: c.text, textCut: c.cut } : { text: c.text };
}

/** Parse a jsonl transcript line into a normalized event, or null to skip. */
export function parseTranscriptLine(line: string): TranscriptEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const type = ev.type;
  const ts = typeof ev.ts === "string" ? ev.ts : "";
  switch (type) {
    case "user":
    case "assistant":
      return {
        ts,
        type,
        ...(typeof ev.text === "string" ? cappedText(ev.text) : {}),
      };
    case "tool_call":
      return {
        ts,
        type,
        name: typeof ev.name === "string" ? ev.name : undefined,
        blocks: describeArguments(ev.arguments ?? ev.raw_arguments).map((b) => capDisplayBlock(b)),
      };
    case "tool_result": {
      // Decode BEFORE capping, so a long result stays valid JSON while it is unescaped.
      const decoded = typeof ev.text === "string" ? decodeToolResult(ev.text) : null;
      return {
        ts,
        type,
        name: typeof ev.name === "string" ? ev.name : undefined,
        blocks: decoded?.blocks.map((b) => capDisplayBlock(b)),
        status: decoded?.status,
        isError: decoded?.isError || undefined,
      };
    }
    case "image":
      return { ts, type, tool: typeof ev.tool === "string" ? ev.tool : undefined };
    case "status":
      return {
        ts,
        type,
        status: typeof ev.status === "string" ? ev.status : undefined,
        doneDeclared: ev.done_declared === true,
      };
    default:
      // Drop system_prompt (long) and any unknown event types.
      return null;
  }
}

/**
 * Why the system-prompt text is or is not available for a run. Three genuinely
 * different truths that must never collapse into one:
 *   present  — the exact composed prompt, as sent to the model.
 *   withheld — a `transcript.withheld` marker sits where the transcript would
 *              be: the publish security scan quarantined it. Not an error, and
 *              not the same as "there wasn't one".
 *   absent   — no prompt text was recorded (run predates the event, or the
 *              transcript carries no system_prompt line). Unremarkable.
 * Provenance chips come from metrics.json and render in ALL three states.
 */
export type SystemPromptState = "present" | "withheld" | "absent";
export type SystemPromptDisclosure = { state: SystemPromptState; text: string | null };

/**
 * Pull the first system_prompt event's full text out of raw transcript JSONL.
 *
 * Deliberately NOT routed through parseTranscriptLine: that function drops
 * system_prompt on purpose (it is long, and the CRT line stream must not carry
 * it) and other callers depend on that contract holding. This is the one place
 * that reads the event, shared by getRun and readSystemPrompt so the extraction
 * rule lives in exactly one function.
 */
function extractSystemPrompt(raw: string): string | null {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    // Cheap substring reject before paying for JSON.parse on every line.
    if (!trimmed || !trimmed.includes('"system_prompt"')) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev?.type === "system_prompt" && typeof ev.text === "string") return ev.text;
    } catch {
      // A malformed line is not a system_prompt event; keep scanning.
    }
  }
  return null;
}

/**
 * The system prompt a run was given, plus WHY it is unavailable when it is.
 *
 * Reads the run's transcript directly rather than reusing the parsed event
 * stream, because the answer here is about the prompt, not the transcript: a
 * readable transcript with no system_prompt line is "absent", the same as no
 * transcript at all, while a quarantined transcript is "withheld".
 */
export function readSystemPrompt(id: string, root: string = runsDir()): SystemPromptDisclosure {
  // Resolve the id to its dir (active or archive) with containment enforced;
  // an archived run's prompt is disclosed exactly like an active one's.
  const dir = resolveRunDir(id, root);
  if (!dir) return { state: "absent", text: null };

  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, "transcript.jsonl"), "utf8");
  } catch {
    const withheld = fs.existsSync(path.join(dir, WITHHELD_MARKER));
    return { state: withheld ? "withheld" : "absent", text: null };
  }

  const text = extractSystemPrompt(raw);
  return text === null ? { state: "absent", text: null } : { state: "present", text: redactForPublic(text) };
}

export type RunDetail = RunSummary & {
  transcript: TranscriptEvent[];
  systemPrompt: string | null;
};

/**
 * A single run plus its parsed transcript, or null if the dir is absent/invalid.
 * The `system_prompt` event is pulled out into `systemPrompt` (full, untruncated)
 * and kept OUT of the CRT line stream — it is long and shown separately.
 */
/** Summary only: no transcript read. The run page's first paint needs just this. */
export function getRunSummary(id: string, root: string = runsDir()): RunSummary | null {
  const dir = resolveRunDir(id, root);
  return dir ? buildSummary(id, dir) : null;
}

/** Transcript lines + system prompt only (no summary): the run page streams this after first paint. */
export function readRunTranscript(
  id: string,
  root: string = runsDir(),
): { transcript: TranscriptEvent[]; systemPrompt: string | null } | null {
  const dir = resolveRunDir(id, root);
  if (!dir) return null;
  return readTranscriptAt(dir);
}

/**
 * The source state of every animated-version run in `runs`, keyed by the variant run's id: the source is looked up in the
 * active pool, then the archive; absent from both = "deleted". Cheap: one archive stat per variant run whose source is
 * not active.
 */
export function variantSourceStates(runs: readonly RunSummary[], root: string = runsDir()): Map<string, SourceState> {
  return new Map([...variantSources(runs, root)].map(([id, s]) => [id, s.state]));
}

/** The source run (active, else archived, else null) and its state, for every animated-version run in `runs`. */
export function variantSources(runs: readonly RunSummary[], root: string = runsDir()): Map<string, { source: RunSummary | null; state: SourceState }> {
  const out = new Map<string, { source: RunSummary | null; state: SourceState }>();
  const withVariant = runs.filter((r) => r.variant);
  if (withVariant.length === 0) return out;
  const active = new Map(listRuns(root).map((r) => [r.id, r]));
  for (const run of withVariant) {
    const id = run.variant!.sourceRunId;
    const source = active.get(id) ?? getRunSummary(id, root);
    out.set(run.id, { source, state: sourceStateOf(run.variant!, source ? { archived: !!source.archived || !active.has(id), finishedAt: source.finishedAt } : null) });
  }
  return out;
}

export function getRun(id: string, root: string = runsDir()): RunDetail | null {
  const dir = resolveRunDir(id, root);
  if (!dir) return null;
  const summary = buildSummary(id, dir);
  if (!summary) return null;
  return { ...summary, ...readTranscriptAt(dir) };
}

function readTranscriptAt(dir: string): { transcript: TranscriptEvent[]; systemPrompt: string | null } {
  const transcript: TranscriptEvent[] = [];
  let systemPrompt: string | null = null;
  try {
    const raw = fs.readFileSync(path.join(dir, "transcript.jsonl"), "utf8");
    // parseTranscriptLine already drops system_prompt from the line stream, so
    // the loop needs no special case — the text comes from the shared extractor.
    const prompt = extractSystemPrompt(raw);
    systemPrompt = prompt === null ? null : redactForPublic(prompt);
    // Redact the parsed events, not the raw lines: the llm_call lines (most of the bytes) are dropped
    // by the parser anyway, and every string a CRT line shows is in the event.
    const redact = publicRedactionOn()
      ? (event: TranscriptEvent) => redactJsonValue(event, { terms: serverRedactTerms(), secrets: true })
      : (event: TranscriptEvent) => event;
    for (const line of raw.split(/\r?\n/)) {
      const parsed = parseTranscriptLine(line);
      if (parsed) transcript.push(redact(parsed));
    }
  } catch {
    // no transcript on disk yet
  }

  return { transcript, systemPrompt };
}

/**
 * The most recent arrival: the contestant whose FIRST run (earliest stamp) is
 * the most recent among all contestants. Drives the masthead "X has entered the
 * arena" ticker. Returns the contestant slug, or null when there are no runs.
 */
export function newestContestant(runs: RunSummary[] = listRuns()): string | null {
  const firstStamp = new Map<string, string>();
  for (const run of runs) {
    const seen = firstStamp.get(run.contestant);
    if (seen === undefined || run.stamp < seen) firstStamp.set(run.contestant, run.stamp);
  }
  let newest: string | null = null;
  let newestStamp = "";
  for (const [contestant, stamp] of firstStamp) {
    if (stamp > newestStamp) {
      newestStamp = stamp;
      newest = contestant;
    }
  }
  return newest;
}

function mean(values: (number | null)[]): number | null {
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function sum(values: (number | null)[]): number | null {
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0);
}

/** Per-contestant aggregate rows (newest-first stable) plus arena totals. */
export function aggregate(runs: RunSummary[] = listRuns()): Aggregate {
  const groups = new Map<string, RunSummary[]>();
  for (const run of runs) {
    const list = groups.get(run.contestant);
    if (list) list.push(run);
    else groups.set(run.contestant, [run]);
  }

  const rows: AggregateRow[] = [];
  for (const [contestant, list] of groups) {
    const done = list.filter((r) => r.doneDeclared).length;
    const completed = list.filter((r) => r.status === "ok").length;
    rows.push({
      contestant,
      harness: list[0].harness,
      runs: list.length,
      doneRate: list.length ? done / list.length : 0,
      completionRate: list.length ? completed / list.length : 0,
      completed,
      avgCost: mean(list.map((r) => r.costUsd)),
      avgCalls: mean(list.map((r) => r.toolCalls)),
      avgDurationS: mean(list.map((r) => r.durationS)),
    });
  }
  rows.sort((a, b) => b.doneRate - a.doneRate || b.runs - a.runs);

  const tasks = new Set(runs.map((r) => r.task));
  return {
    rows,
    totals: {
      contestants: groups.size,
      tasks: tasks.size,
      runs: runs.length,
      votes: 0,
      totalCostUsd: sum(runs.map((run) => run.costUsd)),
    },
  };
}
