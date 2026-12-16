// User intent: a splat or other non-eval job in the Eval Lab queue says what it is (which run, which
// settings), where it is (stage, progress, elapsed) and how it shares the runner with evals, instead of
// only its type and run id. Evals and Blender jobs take turns on a runner; they never run together.
import type { QueueJob } from "./evalWorkspace";
import { parseRunId } from "./runId";

/** What the console reports for a running splat / splat-bench job (progress.json or the bench status). */
export type JobStageProgress = {
  kind?: string;
  stage?: string | null;
  stages?: { name: string; label?: string; state: string }[];
  views?: { done: number; total: number } | null;
  train?: { step: number | null; total: number } | null;
  pct?: number | null;
  eta_s?: number | null;
  stale?: boolean;
};

export type JobInfo = {
  title: string;
  /** The run the job works on, as task and model; null when it has no run. */
  run: { id: string; task: string | null; model: string | null } | null;
  /** Settings worth reading at a glance, e.g. "400 views × 40k steps". */
  settings: string[];
  stage: string | null;
  stages: { name: string; state: string }[];
  pct: number | null;
  /** "212 / 400 views" or "step 16k / 40k". */
  detail: string | null;
  elapsedS: number | null;
  stale: boolean;
  /** How this job shares the runner with evals, in one plain line. */
  sharing: string;
  /** Why a waiting job isn't running yet. */
  waiting: string | null;
};

const TITLES: Record<string, string> = {
  splat: "SPLAT",
  "splat-bench": "SPLAT BENCH",
  "optimize-glb": "OPTIMIZE GLB",
  "material-preview": "MATERIAL PREVIEW",
  "orbit-video": "ORBIT VIDEO",
  "strip-transcript": "STRIP TRANSCRIPT",
};

const STAGE_NAMES: Record<string, string> = { trained: "train", lod: "LOD" };

function k(n: number): string {
  return n >= 1000 && n % 1000 === 0 ? `${n / 1000}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

type ExtraJob = QueueJob & {
  subject?: { run_id?: string } | null;
  params?: Record<string, unknown> | null;
  lane?: string;
  class?: string;
  job_class?: string;
  blocked_reason?: string | null;
  preemptions?: number;
  attempt?: number;
};

export function describeJob(job: QueueJob, now: number = Date.now()): JobInfo {
  const j = job as ExtraJob;
  const type = j.type || "eval";
  const runId = j.run_id || j.subject?.run_id || null;
  const parsed = runId ? parseRunId(runId) : null;
  const params = j.params ?? {};
  const num = (key: string) => (typeof params[key] === "number" ? (params[key] as number) : null);
  const settings: string[] = [];
  if (type === "splat" || type === "splat-bench") {
    if (typeof params.variant === "string") settings.push(params.variant);
    const views = num("views"), steps = num("steps");
    if (views != null || steps != null) settings.push(`${views ?? "default"} views × ${steps != null ? k(steps) : "default"} steps`);
    if (num("resolution") != null) settings.push(`${num("resolution")} px`);
    if (num("samples") != null) settings.push(`${num("samples")} spp`);
    if (typeof params.planner === "string" && params.planner !== "coverage") settings.push(`${params.planner} planner`);
    if (!settings.length) settings.push("runner defaults (config.toml [splat])");
  }
  const progress = (j.status === "running" ? j.progress : null) as JobStageProgress | null;
  const stages = (progress?.stages ?? []).map((s) => ({ name: STAGE_NAMES[s.name] ?? s.label?.toLowerCase() ?? s.name, state: s.state }));
  let detail: string | null = null;
  if (progress?.views && progress.stage === "views") detail = `${progress.views.done} / ${progress.views.total} views rendered`;
  else if (progress?.train && (progress.stage === "trained" || progress.stage === "train") && progress.train.step != null) detail = `step ${k(progress.train.step)} / ${k(progress.train.total)}`;
  const started = j.started_iso ? Date.parse(j.started_iso) : NaN;
  const lane = j.lane ?? "blender";
  const cls = j.class ?? j.job_class ?? "";
  const preempted = j.preemptions ?? 0;
  let sharing: string;
  if (lane === "cpu") sharing = "CPU job: runs beside the Blender job on this runner.";
  else if (cls === "maintenance") {
    sharing = "Takes the runner's one Blender slot when no eval waits; a queued eval stops it, and it is requeued to resume from its finished stages."
      + (preempted ? ` Stopped for evals ${preempted} time${preempted === 1 ? "" : "s"} so far.` : "");
  } else sharing = "Uses the runner's one Blender slot; evals and Blender jobs take turns.";
  return {
    title: TITLES[type] ?? type.replace(/-/g, " ").toUpperCase(),
    run: runId ? { id: runId, task: parsed?.task ?? null, model: parsed?.modelSlug ?? null } : null,
    settings,
    stage: progress?.stage ? (STAGE_NAMES[progress.stage] ?? progress.stage) : null,
    stages,
    pct: typeof progress?.pct === "number" ? Math.max(0, Math.min(1, progress.pct)) : null,
    detail,
    elapsedS: j.status === "running" && Number.isFinite(started) ? Math.max(0, (now - started) / 1000) : null,
    stale: !!progress?.stale,
    sharing,
    waiting: j.status === "pending" ? (j.blocked_reason ?? null) : null,
  };
}
