// User intent: the dev-side engine behind the /dev/splats PROCESS button — for each chosen run, seed it to the
// chosen runner (scene.blend + metrics.json over the LAN) and then queue a `splat` job there, one run at a
// time, remembering per-run state (waiting / seeding / queued / failed) for the tracker to show.
import fs from "node:fs";
import path from "node:path";
import { loadRunnerConnectionById } from "./runnerConnection";
import { runnerHeaders, safeRunId } from "./runnerPull";
import { upstreamRunnerUrl } from "./runnerProxy";
import { resolveRunsDir } from "./runsDir";
import { seedRun, type SeedProgress, type SeedResult } from "./runSeed";
import { isLoopbackRunner, type SyncRunner } from "./runSync";
import { detectSplatStages, heroStatsBlank, MAX_PROCESS_PER_CLICK, type SplatControlEntry, type SplatControlStatus } from "./splatRelease";
import { pinnedLanFetch, type LanFetch } from "./syncTransport";

export const SPLAT_JOB_ORIGIN = "splat-tracker";
const MAX_ENTRIES = 1000;

export type SplatSubmitResult = {
  accepted: string[];
  /** Already waiting or being seeded: not added twice. */
  already: string[];
  rejected: { run_id: string; reason: string }[];
};

export class SplatSubmitError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "SplatSubmitError";
  }
}

export type ControllerDeps = {
  runsDir: () => string;
  loadRunner: (id: string) => SyncRunner | null;
  seed: (runner: SyncRunner, runId: string, onProgress: (p: SeedProgress) => void) => Promise<SeedResult>;
  /** POST /api/jobs on the runner. The console dedupes identical pending/running jobs by key. */
  queueSplat: (runner: SyncRunner, runId: string) => Promise<{ id: string; deduped: boolean }>;
  now: () => number;
};

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Why a splat cannot be made of this local run, or null when it can (also the passive-splatting feeder\'s rule). */
export function splatRefusal(runsDir: string, id: string): string | null {
  const dir = path.join(runsDir, id);
  const metrics = readJson(path.join(dir, "metrics.json"));
  if (!metrics) return "not a finished run here";
  if (metrics.status !== "ok") return `run status is ${String(metrics.status)}, not ok`;
  if (!fs.existsSync(path.join(dir, "scene.blend"))) return "no scene.blend locally (stripped or not synced)";
  // Same rule as the runner's own check (capture.run_hero_is_blank): the capture flag or the raw hero stats.
  const capture = metrics.capture as { hero_blank?: unknown } | undefined;
  if (capture?.hero_blank === true || heroStatsBlank(readJson(path.join(dir, "renders", "capture_result.json"))?.hero_stats)) {
    return "blank hero render (nothing to splat)";
  }
  if (detectSplatStages(dir).stages.lod) return "already has a compressed splat";
  return null;
}

export class SplatController {
  private entries = new Map<string, SplatControlEntry>();
  private queue: string[] = [];
  private draining: Promise<void> | null = null;

  constructor(private readonly deps: ControllerDeps) {}

  status(): SplatControlStatus {
    const entries = [...this.entries.values()];
    return { active: entries.some((e) => e.state === "waiting" || e.state === "seeding"), entries };
  }

  /** Validate, mark the runs waiting and start the serial seed+queue loop. Returns at once. */
  submit(runnerId: string, runIds: string[]): SplatSubmitResult {
    const runner = this.deps.loadRunner(runnerId);
    if (!runner) throw new SplatSubmitError(404, `unknown runner: ${runnerId}`);
    const unique = [...new Set(runIds)];
    if (!unique.length) throw new SplatSubmitError(400, "no runs chosen");
    if (unique.length > MAX_PROCESS_PER_CLICK) throw new SplatSubmitError(400, `at most ${MAX_PROCESS_PER_CLICK} runs per click`);
    const result: SplatSubmitResult = { accepted: [], already: [], rejected: [] };
    for (const raw of unique) {
      const id = safeRunId(raw);
      if (!id) {
        result.rejected.push({ run_id: raw, reason: "not a run id" });
        continue;
      }
      const current = this.entries.get(id);
      if (current && (current.state === "waiting" || current.state === "seeding")) {
        result.already.push(id);
        continue;
      }
      const reason = splatRefusal(this.deps.runsDir(), id);
      if (reason) {
        result.rejected.push({ run_id: id, reason });
        continue;
      }
      this.set(id, { run_id: id, runner_id: runnerId, state: "waiting" });
      this.queue.push(id);
      result.accepted.push(id);
    }
    this.prune();
    if (this.queue.length && !this.draining) this.draining = this.drain().finally(() => (this.draining = null));
    return result;
  }

  /** Resolves when the seed+queue loop is idle (tests). */
  idle(): Promise<void> {
    return this.draining ?? Promise.resolve();
  }

  private set(id: string, patch: Partial<SplatControlEntry> & Pick<SplatControlEntry, "run_id" | "runner_id" | "state">) {
    const prev = this.entries.get(id);
    const next: SplatControlEntry = { ...(prev && prev.runner_id === patch.runner_id ? prev : {}), ...patch, updated_at: new Date(this.deps.now()).toISOString() };
    if (patch.state !== "seeding") {
      delete next.file;
      delete next.bytes_done;
      delete next.bytes_total;
    }
    if (patch.state !== "failed" && patch.state !== "queued") delete next.detail;
    this.entries.set(id, next);
  }

  private prune(): void {
    if (this.entries.size <= MAX_ENTRIES) return;
    for (const [id, e] of this.entries) {
      if (this.entries.size <= MAX_ENTRIES) break;
      if (e.state === "queued" || e.state === "failed") this.entries.delete(id);
    }
  }

  private async drain(): Promise<void> {
    for (let id = this.queue.shift(); id !== undefined; id = this.queue.shift()) {
      const entry = this.entries.get(id);
      if (!entry || entry.state !== "waiting") continue;
      const runner = this.deps.loadRunner(entry.runner_id);
      const base = { run_id: id, runner_id: entry.runner_id };
      if (!runner) {
        this.set(id, { ...base, state: "failed", detail: `runner ${entry.runner_id} is no longer registered` });
        continue;
      }
      try {
        this.set(id, { ...base, state: "seeding" });
        await this.deps.seed(runner, id, (p) =>
          this.set(id, { ...base, state: "seeding", file: p.file, bytes_done: p.bytes_done, bytes_total: p.bytes_total, detail: p.phase }),
        );
        const job = await this.deps.queueSplat(runner, id);
        this.set(id, { ...base, state: "queued", job_id: job.id, detail: job.deduped ? "already queued on the runner" : undefined });
      } catch (error) {
        this.set(id, { ...base, state: "failed", detail: error instanceof Error ? error.message : "failed" });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Real dependencies and the process-wide instance (survives Next HMR like the run-sync engine)
// ---------------------------------------------------------------------------------------------

async function errorText(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body?.error === "string") return body.error;
  } catch {
    // not JSON
  }
  return `HTTP ${response.status}`;
}

export async function queueSplatJob(runner: SyncRunner, runId: string, fetchImpl: typeof fetch = fetch): Promise<{ id: string; deduped: boolean }> {
  const response = await fetchImpl(upstreamRunnerUrl(["api", "jobs"], "", runner.connection), {
    method: "POST",
    headers: { ...(runnerHeaders(runner.connection) as Record<string, string> | undefined), "content-type": "application/json" },
    body: JSON.stringify({ type: "splat", subject: { runs: [runId] }, origin: SPLAT_JOB_ORIGIN }),
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`runner refused the splat job (${response.status}): ${await errorText(response)}`);
  const body = (await response.json()) as { jobs?: Array<{ id?: unknown }>; deduped?: unknown };
  const id = body.jobs?.[0]?.id;
  if (typeof id !== "string") throw new Error("runner answered without a job id");
  return { id, deduped: body.deduped === true };
}

export function defaultDeps(lanFetch: LanFetch = pinnedLanFetch): ControllerDeps {
  return {
    runsDir: resolveRunsDir,
    loadRunner: (id) => {
      const connection = loadRunnerConnectionById(id);
      return connection ? { id, name: id, connection } : null;
    },
    seed: async (runner, runId, onProgress) => {
      // A console on this PC reads the same runs/: the run is already where the job will look.
      if (isLoopbackRunner(runner.connection)) return { run_id: runId, status: "already-there", uploaded: [], skipped: [], bytes_sent: 0 };
      return seedRun(runner, runId, { runsDir: resolveRunsDir(), fetchImpl: fetch, lanFetch, now: Date.now }, onProgress);
    },
    queueSplat: (runner, runId) => queueSplatJob(runner, runId),
    now: Date.now,
  };
}

const KEY = "__benchSplatController";
export function getSplatController(): SplatController {
  const g = globalThis as unknown as Record<string, SplatController | undefined>;
  return (g[KEY] ??= new SplatController(defaultDeps()));
}
