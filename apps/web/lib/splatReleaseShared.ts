// User intent: the client-safe half of the Splats release tracker — stage names, row/control types and the pure
// helpers that decide what PROCESS may do — importable from the /dev/splats component without pulling in fs.
import { taskOutputs, type Deliverable } from "./autoView";

/** Ordered pipeline stages. Each is detected from files under runs/<id>/splat/ (status.json can override). */
export const SPLAT_STAGES = ["views", "trained", "lod", "published"] as const;
export type SplatStage = (typeof SPLAT_STAGES)[number];

export const STAGE_LABEL: Record<SplatStage, string> = {
  views: "VIEWS",
  trained: "TRAINED",
  lod: "COMPRESSED",
  published: "PUBLISHED",
};

/** status.json "stage" values written by the runner's splat job (harness splat.py STATUS_STAGES). blank = the hero render is blank, skipped (not a failure). */
export const SPLAT_STATUS_STAGES = ["pending", "views", "trained", "lod", "done", "failed", "blank"] as const;
export type SplatStatusStage = (typeof SPLAT_STATUS_STAGES)[number];

export type JobState = "pending" | "running" | "done" | "failed";

/** What the tracker shows of a running job's live progress (the console's job "progress", slimmed). */
export interface SplatJobProgress {
  /** Stage label of the running stage: "rendering views", "training", ... */
  stage: string;
  chips: { label: string; state: string }[];
  /** The current stage's bar, 0..1, or null when unknown. */
  fraction: number | null;
  barText: string;
  /** Whole-job progress 0..1. */
  overall: number | null;
  detail: string;
  stale: boolean;
  /** Changes when the console has a newer picture; null when there is none. */
  previewStamp: string | null;
  previewLabel: string;
}

export interface SplatRunJob {
  id: string;
  state: JobState;
  runner?: string;
  /** Registry id of the runner holding the job, for the preview proxy. */
  runnerId?: string;
  detail?: string;
  progress?: SplatJobProgress;
}

/** Same-origin URL of a running job's preview JPEG through the dev runner proxy (BENCH_DEV only, token added server-side). */
export function jobPreviewUrl(job: Pick<SplatRunJob, "id" | "runnerId" | "progress">): string | null {
  const stamp = job.progress?.previewStamp;
  if (!stamp || !job.id) return null;
  const query = new URLSearchParams();
  if (job.runnerId) query.set("bench_runner", job.runnerId);
  query.set("v", stamp); // new picture, new URL: the browser refetches exactly when it changed
  return `/api/dev/runner/api/jobs/${encodeURIComponent(job.id)}/preview?${query}`;
}

export interface SplatRunRow {
  id: string;
  task: string;
  slug: string;
  /** done flag per stage */
  stages: Record<SplatStage, boolean>;
  /** Highest contiguous finished stage, or null when nothing exists yet. */
  reached: SplatStage | null;
  hasScene: boolean;
  /** scene.blend is present locally: the only input a splat job can be seeded from. */
  hasBlend: boolean;
  /** Bytes of the compressed LOD tree when present. */
  lodBytes: number | null;
  error?: string;
  /** status.json "stage" when the runner has written one (synced from the runner). */
  statusStage?: SplatStatusStage;
  job?: SplatRunJob;
  /** Dev-PC side of a PROCESS click: seeding the run to a runner, or why that failed. */
  control?: SplatControlEntry;
  /** The task's deliverable (tasks/<id>.md); null = task file not found here. Every task with a scene gets a splat (autoView taskOutputs). */
  deliverable?: Deliverable | null;
  /** splat/status.json says done with an ok quality verdict: AUTO may open the splat (splatContract.splatAutoReady). */
  autoReady?: boolean;
  /** The task's default first view (tasks/<id>.md), so the Eval Lab detail resolves AUTO like the run page. */
  defaultView?: "2d" | "3d";
}

/** What the PROCESS control is doing for one run before the runner's own job takes over. */
export interface SplatControlEntry {
  run_id: string;
  runner_id: string;
  /** waiting = accepted, seeding is serial so it has not started yet. queued = a splat job is on the runner. */
  state: "waiting" | "seeding" | "queued" | "failed";
  detail?: string;
  file?: string;
  bytes_done?: number;
  bytes_total?: number;
  job_id?: string;
  updated_at: string;
}

export interface SplatControlStatus {
  active: boolean;
  entries: SplatControlEntry[];
}

export interface WorkstreamRow {
  id: string;
  title: string;
  status: string;
  gate: string;
}

export type CheckStatus = "todo" | "doing" | "done" | "blocked";
export interface ChecklistItem {
  id: string;
  group: "pipeline" | "pages" | "data";
  label: string;
  status: CheckStatus;
  note?: string;
}

export interface ReleaseManifest {
  title?: string;
  workstreams: string[];
  checks: ChecklistItem[];
}

export interface StageTotals {
  eligible: number;
  withScene: number;
  byStage: Record<SplatStage, number>;
  running: number;
  pending: number;
  failed: number;
  /** Runs being seeded to a runner (or waiting for their turn). */
  seeding: number;
  /** Runs the splat job skipped because the hero render is blank. */
  blank: number;
}

/** Mirror of harness capture.py hero_is_blank: near-uniform luminance stats (stddev and spread both tiny). */
export const HERO_BLANK_STDDEV = 0.01;
export const HERO_BLANK_RANGE = 0.02;
export function heroStatsBlank(stats: unknown): boolean {
  if (!stats || typeof stats !== "object") return false;
  const s = stats as Record<string, unknown>;
  const stddev = Number(s.stddev);
  const spread = Number(s.max) - Number(s.min);
  if (s.stddev == null || s.max == null || s.min == null || !Number.isFinite(stddev) || !Number.isFinite(spread)) return false;
  return stddev < HERO_BLANK_STDDEV && spread < HERO_BLANK_RANGE;
}

/** Attach each run's PROCESS control entry (seeding / queued / failed) from the dev-side controller. */
export function attachControl(rows: SplatRunRow[], entries: SplatControlEntry[]): SplatRunRow[] {
  const byRun = new Map(entries.map((e) => [e.run_id, e]));
  return rows.map((row) => (byRun.has(row.id) ? { ...row, control: byRun.get(row.id) } : row));
}

export const isSeeding = (row: SplatRunRow) => row.control?.state === "seeding" || row.control?.state === "waiting";

/** A job exists on a runner for this run and has not ended. */
const hasLiveJob = (row: SplatRunRow) => row.job?.state === "running" || row.job?.state === "pending";

/**
 * The one state to show for a run's processing: the dev-side seeding/failure first, then the runner's job.
 * "queued" is a splat job waiting on the runner; "running" is training.
 */
export type ProcessState = "seeding" | "queued" | "running" | "failed" | "done" | "blank";
export function processState(row: SplatRunRow): { state: ProcessState; detail?: string } | null {
  if (isSeeding(row)) return { state: "seeding", detail: row.control?.state === "waiting" ? "waiting for its turn" : row.control?.detail };
  if (row.job?.state === "running") return { state: "running" };
  if (row.job?.state === "pending") return { state: "queued" };
  if (isBlank(row)) return { state: "blank", detail: "blank hero render, skipped" };
  if (row.job?.state === "failed") return { state: "failed", detail: row.error ?? row.job.detail };
  if (row.statusStage === "failed" || row.error) return { state: "failed", detail: row.error ?? "splat job failed" };
  if (row.control?.state === "failed") return { state: "failed", detail: row.control.detail };
  if (row.control?.state === "queued") return { state: "queued", detail: row.control.detail };
  if (row.job?.state === "done") return { state: "done" };
  return null;
}

/** The runner skipped this run because its hero render is blank: not started, not failed, nothing to do. */
export const isBlank = (row: SplatRunRow) => row.statusStage === "blank";

/** Can PROCESS act on this run: scene.blend is here, no compressed splat yet, nothing in flight for it, and its
 *  task gets a splat (every task does since 2026-11-30, GLB-deliverable ones too: autoView taskOutputs mirrors
 *  harness/blenderbench/outputs.py). */
export function isProcessable(row: SplatRunRow): boolean {
  return row.hasBlend && !row.stages.lod && !hasLiveJob(row) && !isSeeding(row) && !isBlank(row) && (row.deliverable == null || taskOutputs(row.deliverable).splat);
}

/** Give each row its task's deliverable, looked up once per task (the feed route passes the tasks/ table). */
export function attachDeliverables(rows: SplatRunRow[], deliverableOf: (task: string) => Deliverable | null): SplatRunRow[] {
  const cache = new Map<string, Deliverable | null>();
  return rows.map((row) => {
    if (!cache.has(row.task)) cache.set(row.task, row.task ? deliverableOf(row.task) : null);
    return { ...row, deliverable: cache.get(row.task) ?? null };
  });
}

/**
 * Where a run stands for MAKE SPLAT in the Eval Lab: it can get one, it has one, a job is queued or running,
 * or why not. Same rules as the runner's splat chain (protocol.splat_chain_wanted, outputs.outputs_for): status ok,
 * a task that gets a splat (all of them), hero not blank, no finished splat, no live splat job. `row` is the run's tracker row (undefined when the
 * run is not on this PC, e.g. not synced yet).
 */
export type SplatMakeState =
  | { kind: "eligible"; note?: string }
  | { kind: "has-splat"; note?: string }
  | { kind: "queued"; job?: SplatRunJob; detail?: string }
  | { kind: "running"; job: SplatRunJob }
  | { kind: "blocked"; reason: string };

export function splatMakeState(run: { status?: string | null }, row: SplatRunRow | undefined): SplatMakeState {
  if (run.status !== "ok") return { kind: "blocked", reason: `only status-ok runs get a splat (this one is ${run.status ?? "unknown"})` };
  if (!row) return { kind: "blocked", reason: SPLAT_NOT_SYNCED_REASON };
  if (row.job?.state === "running") return { kind: "running", job: row.job };
  if (row.job?.state === "pending") return { kind: "queued", job: row.job };
  if (isSeeding(row)) return { kind: "queued", detail: sendingDetail(row.control!) };
  if (row.deliverable && !taskOutputs(row.deliverable).splat) return { kind: "blocked", reason: "this task gets no splat" };
  if (row.deliverable === null) return { kind: "blocked", reason: SPLAT_NO_TASK_REASON };
  if (isBlank(row)) return { kind: "blocked", reason: "blank hero render: nothing to splat" };
  if (row.stages.lod || row.statusStage === "done") return { kind: "has-splat" };
  // Finished on the runner, not synced here yet: offering another would only queue a duplicate.
  if (row.job?.state === "done") return { kind: "has-splat", note: `made${row.job.runner ? ` on ${row.job.runner}` : ""}, syncing to this PC` };
  // A send from this PC that failed never reached a runner, so nothing else records it: say why on the card.
  if (row.control?.state === "failed") return { kind: "eligible", note: `sending it to a runner failed: ${row.control.detail ?? "unknown reason"}` };
  const failed = row.job?.state === "failed" || row.statusStage === "failed" || !!row.error;
  return failed ? { kind: "eligible", note: "the last splat job failed" } : { kind: "eligible" };
}

/** What a card says while this PC is uploading a run to a runner (lib/splatControl). */
function sendingDetail(control: SplatControlEntry): string {
  if (control.state === "waiting") return "waiting to be sent to a runner";
  const share = control.bytes_total ? ` · ${Math.round(((control.bytes_done ?? 0) / control.bytes_total) * 100)}%` : "";
  return `being sent to a runner${share}`;
}

/** The reason splatState shows before the tracker feed has loaded: not "missing", just not known yet. */
export const SPLAT_CHECKING_REASON = "checking splat state…";
/** Blocked reasons that say nothing about whether a splat exists: this PC just cannot tell. */
export const SPLAT_NOT_SYNCED_REASON = "not on this PC yet: SYNC NOW, then try again";
export const SPLAT_NO_TASK_REASON = "task file not found on this PC";

/** How the Results tab groups a run's splat state: has one, lacks one (eligible or blocked for a real reason), a job is on the way, or this PC cannot tell (feed loading, run not synced, task file missing). */
export type SplatBucket = "ready" | "missing" | "pending" | "unknown";

export function splatBucket(state: SplatMakeState): SplatBucket {
  if (state.kind === "has-splat") return "ready";
  if (state.kind === "queued" || state.kind === "running") return "pending";
  if (state.kind === "blocked" && (state.reason === SPLAT_CHECKING_REASON || state.reason === SPLAT_NOT_SYNCED_REASON || state.reason === SPLAT_NO_TASK_REASON)) return "unknown";
  return "missing";
}

/** The badge on a run card: short label plus the sentence that says why. */
export function splatBadge(state: SplatMakeState): { bucket: SplatBucket; label: string; title: string } {
  const bucket = splatBucket(state);
  switch (state.kind) {
    case "has-splat": return { bucket, label: "SPLAT", title: state.note ? `A finished splat exists (${state.note})` : "A finished splat exists for this run" };
    case "queued": return { bucket, label: "SPLAT QUEUED", title: "A splat job is waiting for a runner" };
    case "running": return { bucket, label: "SPLAT RUNNING", title: "A splat job is running now" };
    case "eligible": return { bucket, label: "NO SPLAT", title: `No splat yet${state.note ? ` (${state.note})` : ""}: MAKE SPLAT can queue one` };
    case "blocked": return bucket === "unknown"
      ? { bucket, label: "SPLAT ?", title: state.reason === SPLAT_CHECKING_REASON ? "Checking which runs have a splat" : `Not known whether a splat exists: ${state.reason}` }
      : { bucket, label: "NO SPLAT", title: `No splat, and none can be made: ${state.reason}` };
  }
}

export interface SplatSummary { ready: number; missing: number; pending: number; unknown: number }

export function summarizeSplats(states: readonly SplatMakeState[]): SplatSummary {
  const out: SplatSummary = { ready: 0, missing: 0, pending: 0, unknown: 0 };
  for (const state of states) out[splatBucket(state)] += 1;
  return out;
}

/** What a task's runs must produce, for the card's OUTPUTS line. Rules come from taskOutputs (mirror of outputs.py); `capturesVideo` is taskCapturesVideo of the task (lib/tasksData videoTaskIds), the same input the vote pool uses. */
export function taskOutputLabels(deliverable: Deliverable | null | undefined, capturesVideo: boolean): { outputs: string[]; kind: string; title: string } {
  if (!deliverable) return { outputs: [], kind: "outputs unknown", title: "The task file was not found on this PC, so what its runs must produce is not known" };
  const o = taskOutputs(deliverable, capturesVideo);
  const outputs = [...(o.splat ? ["SPLAT"] : []), ...(o.glb ? ["GLB"] : []), ...(o.video ? ["VIDEO"] : [])];
  if (!o.splat) {
    return { outputs, kind: "animated scene → video", title: "An animated version of a model's own scene: its runs produce VIDEO and no static splat (the source run's splat shows the still scene). Voting never waits for a splat." };
  }
  const gate = o.gatesVoteOnSplat
    ? "Voting waits for the splat: a run without a finished splat is not dealt into a pair."
    : o.glb ? "Judged on its GLB; the splat is an extra view and never gates voting."
    : "Judged on its video; the splat is an extra view and never gates voting.";
  const kind = o.glb ? "3D asset (GLB) + splat" : o.video ? "animation → video (+ splat)" : "3D scene → splat";
  return { outputs, kind, title: `${o.glb ? "A 3D asset task" : o.video ? "An animation task" : "A 3D scene task"}: its runs produce ${outputs.join(", ")}. ${gate}` };
}

/** Distinct tasks per output kind, for the summary line ("glb" tasks also need a GLB; "unknown" had no task file). */
export function countTaskKinds(tasks: ReadonlyMap<string, Deliverable | null>): { scene: number; glb: number; video: number; unknown: number; glbTasks: string[] } {
  const out = { scene: 0, glb: 0, video: 0, unknown: 0, glbTasks: [] as string[] };
  for (const [task, deliverable] of tasks) {
    if (deliverable === "glb") { out.glb += 1; out.glbTasks.push(task); } else if (deliverable === "scene") out.scene += 1; else if (deliverable === "video") out.video += 1; else out.unknown += 1;
  }
  out.glbTasks.sort();
  return out;
}

/** Not started at all (no stage, no job, no failure) and processable: what "next N" walks through. */
export function isNotStarted(row: SplatRunRow): boolean {
  return isProcessable(row) && !row.reached && !row.job && !row.error && row.control?.state !== "failed" && row.control?.state !== "queued";
}

export const MAX_PROCESS_PER_CLICK = 50;
export const DEFAULT_PROCESS_COUNT = 10;

/** Run ids a PROCESS click would send: the first `limit` processable rows of `rows` (already filtered, in list order). */
export function pickProcessIds(rows: SplatRunRow[], mode: "filtered" | "next", limit: number): string[] {
  const cap = Math.max(1, Math.min(MAX_PROCESS_PER_CLICK, Math.floor(limit) || DEFAULT_PROCESS_COUNT));
  const eligible = rows.filter(mode === "next" ? isNotStarted : isProcessable);
  return eligible.slice(0, cap).map((r) => r.id);
}

