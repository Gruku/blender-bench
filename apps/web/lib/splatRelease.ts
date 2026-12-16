// User intent: one read-only place that answers "how far along is the Splats release?" — every
// eligible run through the splat stages, the runner's live splat jobs, the task workstreams and the
// page/data checklist — so the release can be driven from a single page instead of from memory.
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { splatAutoReady } from "./splatContract";

import { SPLAT_STAGES, SPLAT_STATUS_STAGES, isBlank, isSeeding, type ChecklistItem, type CheckStatus, type JobState, type ReleaseManifest, type SplatJobProgress, type SplatRunJob, type SplatRunRow, type SplatStage, type SplatStatusStage, type StageTotals, type WorkstreamRow } from "./splatReleaseShared";
export * from "./splatReleaseShared";

/** Marker files per stage, relative to runs/<id>/splat/. A stage is done when ANY of its markers exists. */
const STAGE_MARKERS: Record<SplatStage, string[]> = {
  views: ["views.json"],
  trained: ["model.ply", "train.json", "model.sog"],
  lod: ["lod/lod-meta.json"],
  published: [],
};

function exists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      total += entry.isDirectory() ? dirBytes(full) : fs.statSync(full).size;
    }
  } catch {
    /* unreadable tree counts as empty */
  }
  return total;
}

function readJson(p: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(p, "utf8"));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Stage flags for one run directory. status.json may mark a stage (published) the files cannot show. */
export function detectSplatStages(runDir: string): { stages: Record<SplatStage, boolean>; error?: string; statusStage?: SplatStatusStage } {
  const splatDir = path.join(runDir, "splat");
  const stages = {} as Record<SplatStage, boolean>;
  for (const stage of SPLAT_STAGES) {
    stages[stage] = STAGE_MARKERS[stage].some((marker) => exists(path.join(splatDir, marker)));
  }
  const status = readJson(path.join(splatDir, "status.json"));
  let error: string | undefined;
  let statusStage: SplatStatusStage | undefined;
  if (status) {
    if (typeof status.published_at === "string" && status.published_at) stages.published = true;
    if (typeof status.error === "string" && status.error) error = status.error;
    if ((SPLAT_STATUS_STAGES as readonly unknown[]).includes(status.stage)) statusStage = status.stage as SplatStatusStage;
    // A failed job must always show something, even when it wrote no message.
    if (statusStage === "failed" && !error) error = "splat job failed";
  }
  return { stages, error, statusStage };
}

export function reachedStage(stages: Record<SplatStage, boolean>): SplatStage | null {
  let reached: SplatStage | null = null;
  for (const stage of SPLAT_STAGES) {
    if (!stages[stage]) break;
    reached = stage;
  }
  return reached;
}

/** Every finished (status ok) run in runsDir, with its splat stage flags. Archived runs are not listed. */
export function loadSplatRuns(runsDir: string): SplatRunRow[] {
  let names: string[];
  try {
    names = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  const rows: SplatRunRow[] = [];
  for (const name of names.sort()) {
    if (name.startsWith("_") || name.startsWith(".")) continue;
    const runDir = path.join(runsDir, name);
    const metrics = readJson(path.join(runDir, "metrics.json"));
    if (!metrics || metrics.status !== "ok") continue;
    const { stages, error, statusStage } = detectSplatStages(runDir);
    rows.push({
      id: name,
      task: typeof metrics.task === "string" ? metrics.task : "",
      slug: typeof metrics.slug === "string" ? metrics.slug : "",
      stages,
      reached: reachedStage(stages),
      hasScene: exists(path.join(runDir, "scene.blend")) || exists(path.join(runDir, "scene.glb")),
      hasBlend: exists(path.join(runDir, "scene.blend")),
      lodBytes: stages.lod ? dirBytes(path.join(runDir, "splat", "lod")) : null,
      autoReady: splatAutoReady(readJson(path.join(runDir, "splat", "status.json"))),
      error,
      statusStage,
    });
  }
  return rows;
}

const JOB_STATE: Record<string, JobState> = {
  pending: "pending",
  queued: "pending",
  running: "running",
  ok: "done",
  done: "done",
  finished: "done",
  error: "failed",
  failed: "failed",
  cancelled: "failed",
  preempted: "pending",
};

interface RawJob {
  id?: unknown;
  type?: unknown;
  status?: unknown;
  run_id?: unknown;
  error?: unknown;
  progress?: unknown;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const group = (n: number): string => n.toLocaleString("en-US");

function duration(secs: number): string {
  if (secs < 60) return `${Math.round(secs)} s`;
  if (secs < 3600) return `${Math.round(secs / 60)} min`;
  return `${Math.floor(secs / 3600)} h ${String(Math.round((secs % 3600) / 60)).padStart(2, "0")} min`;
}

/** Slim a splat job's console progress (progress.json as served by GET /api/jobs) for display; undefined when absent. */
export function summarizeJobProgress(raw: unknown): SplatJobProgress | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  const stages = Array.isArray(p.stages) ? (p.stages as Record<string, unknown>[]) : [];
  const running = stages.find((s) => s?.state === "running");
  const chips = stages.map((s) => ({ label: str(s?.label), state: str(s?.state) })).filter((c) => c.label);
  const out: SplatJobProgress = {
    stage: p.state === "failed" ? "failed" : p.state === "done" ? "finished" : "starting",
    chips,
    fraction: null,
    barText: "",
    overall: num(p.pct) === null ? null : Math.min(Math.max(num(p.pct) as number, 0), 1),
    detail: "",
    stale: p.stale === true,
    previewStamp: str((p.preview as Record<string, unknown> | null)?.stamp) || null,
    previewLabel: str((p.preview as Record<string, unknown> | null)?.label),
  };
  const bits: string[] = [];
  const views = (p.views ?? {}) as Record<string, unknown>;
  const train = (p.train ?? {}) as Record<string, unknown>;
  if (running?.name === "views") {
    out.stage = "rendering views";
    const [done, total] = [num(views.done), num(views.total)];
    if (done !== null && total) {
      out.fraction = Math.min(done / total, 1);
      out.barText = `views ${done} / ${total}`;
    }
  } else if (running?.name === "trained") {
    out.stage = "training";
    const [step, total] = [num(train.step), num(train.total)];
    if (step !== null && total) {
      out.fraction = Math.min(step / total, 1);
      out.barText = `step ${group(step)} / ${group(total)}${train.exact === true ? "" : " (est.)"}`;
    } else if (total) {
      out.barText = `starting training, ${group(total)} steps`;
    }
    if (num(train.loss) !== null) bits.push(`loss ${(num(train.loss) as number).toFixed(4)}`);
    if (num(train.splats) !== null) bits.push(`${group(num(train.splats) as number)} splats`);
  } else if (running?.name === "sky") out.stage = "rendering sky";
  else if (running?.name === "lod") out.stage = "compressing (LOD)";
  const eta = num(p.eta_s);
  if (eta !== null) bits.push(`~${duration(eta)} left in this stage`);
  const elapsed = num(p.elapsed_s);
  if (elapsed !== null) bits.push(`elapsed ${duration(elapsed)}`);
  if (out.overall !== null) bits.push(`${Math.round(out.overall * 100)}% overall`);
  out.detail = bits.join(" · ");
  return out;
}

/**
 * Attach one splat job per run from a runner's GET /api/jobs list, which is newest first: the newest job
 * wins (an old failure must not hide a newer success). Only a job that is still active (running, or
 * pending) overrides a finished one, and a running job outranks a pending one.
 */
export function attachSplatJobs(rows: SplatRunRow[], jobs: unknown, runner?: string, runnerId?: string): SplatRunRow[] {
  const byRun = new Map<string, SplatRunJob>();
  const rank: Record<JobState, number> = { running: 3, pending: 2, failed: 0, done: 0 };
  for (const raw of Array.isArray(jobs) ? (jobs as RawJob[]) : []) {
    if (raw.type !== "splat" || typeof raw.run_id !== "string") continue;
    const state = JOB_STATE[String(raw.status)] ?? "pending";
    const prev = byRun.get(raw.run_id);
    if (prev && rank[prev.state] >= rank[state]) continue; // keep the newest unless this one is more active
    byRun.set(raw.run_id, {
      id: String(raw.id ?? ""),
      state,
      runner,
      runnerId,
      detail: typeof raw.error === "string" ? raw.error : undefined,
      progress: state === "running" ? summarizeJobProgress(raw.progress) : undefined,
    });
  }
  return rows.map((row) => (byRun.has(row.id) ? { ...row, job: byRun.get(row.id) } : row));
}

export function summarizeRuns(rows: SplatRunRow[]): StageTotals {
  const totals: StageTotals = {
    eligible: rows.length,
    withScene: rows.filter((r) => r.hasScene).length,
    byStage: { views: 0, trained: 0, lod: 0, published: 0 },
    running: 0,
    pending: 0,
    failed: 0,
    seeding: 0,
    blank: 0,
  };
  for (const row of rows) {
    for (const stage of SPLAT_STAGES) if (row.stages[stage]) totals.byStage[stage] += 1;
    if (isSeeding(row)) totals.seeding += 1;
    if (isBlank(row) && row.job?.state !== "running" && row.job?.state !== "pending") totals.blank += 1;
    if (row.job?.state === "running") totals.running += 1;
    else if (row.job?.state === "pending") totals.pending += 1;
    else if (row.job?.state === "failed" || row.error || (row.control?.state === "failed" && !row.job)) totals.failed += 1;
  }
  return totals;
}

export function loadManifest(repoRoot: string): ReleaseManifest {
  const empty: ReleaseManifest = { workstreams: [], checks: [] };
  const raw = readJson(path.join(repoRoot, "data", "splat-release.json"));
  if (!raw) return empty;
  const workstreams = Array.isArray(raw.workstreams) ? raw.workstreams.filter((w): w is string => typeof w === "string") : [];
  const groups = new Set(["pipeline", "pages", "data"]);
  const statuses = new Set(["todo", "doing", "done", "blocked"]);
  const checks = (Array.isArray(raw.checks) ? raw.checks : []).flatMap((c): ChecklistItem[] => {
    if (!c || typeof c !== "object") return [];
    const item = c as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.label !== "string") return [];
    if (!groups.has(String(item.group)) || !statuses.has(String(item.status))) return [];
    return [
      {
        id: item.id,
        group: item.group as ChecklistItem["group"],
        label: item.label,
        status: item.status as CheckStatus,
        note: typeof item.note === "string" ? item.note : undefined,
      },
    ];
  });
  return { title: typeof raw.title === "string" ? raw.title : undefined, workstreams, checks };
}

/** Task front matter (title/status/gate) for the manifest's workstream ids; unknown ids are reported as missing. */
export function loadWorkstreams(repoRoot: string, ids: string[]): WorkstreamRow[] {
  return ids.map((id) => {
    const file = path.join(repoRoot, ".taskmaster", "tasks", `${id}.md`);
    try {
      const text = fs.readFileSync(file, "utf8");
      const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
      const meta = (match ? parseYaml(match[1]) : {}) as Record<string, unknown>;
      return {
        id,
        title: String(meta.title ?? id),
        status: String(meta.status ?? "unknown"),
        gate: String(meta.gate_state ?? ""),
      };
    } catch {
      return { id, title: id, status: "missing", gate: "" };
    }
  });
}
