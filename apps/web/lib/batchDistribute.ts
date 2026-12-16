// User intent: "distribute" one launch across several runners so they work through different runs
// at once and the batch finishes sooner: split the pairs by estimated duration, keep the runners
// balanced while it runs by moving waiting jobs to idle runners, and never lose or double a job.
import { pairKey, parsePairKey, type EvalTask, type QueueJob } from "./evalWorkspace";
import { tieredEstimate, type TieredSamples } from "./spendEstimate";

/** Used when nothing at all is known about how long runs take. */
export const DEFAULT_RUN_S = 15 * 60;

export type DurationSample = { task: string; contestant: string; status: string; durationS: number | null };

/** Run durations at the spend estimator's tiers (pair, model, field scaled by tool-call budget). */
export function buildDurationHistory(samples: DurationSample[], tasks: EvalTask[]): TieredSamples {
  const pair = new Map<string, number[]>();
  const model = new Map<string, number[]>();
  const field: number[] = [];
  const add = (map: Map<string, number[]>, key: string, value: number) => {
    const list = map.get(key);
    if (list) list.push(value); else map.set(key, [value]);
  };
  for (const run of samples) {
    // Only finished, successful runs say how long a run takes; a crash ends early.
    if (run.status !== "ok" || typeof run.durationS !== "number" || !(run.durationS > 0)) continue;
    field.push(run.durationS);
    add(model, run.contestant, run.durationS);
    add(pair, pairKey(run.task, run.contestant), run.durationS);
  }
  const budgets = new Map<string, number>();
  for (const task of tasks) if (typeof task.budget_tool_calls === "number" && task.budget_tool_calls > 0) budgets.set(task.id, task.budget_tool_calls);
  const values = [...budgets.values()];
  return { pair, model, field, budgets, avgBudget: values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0 };
}

export function estimateDurationS(history: TieredSamples, key: string): number {
  return tieredEstimate(history, key)?.value ?? DEFAULT_RUN_S;
}

/** One runner a distributed launch may use. */
export type SplitTarget = {
  id: string;
  label: string;
  /** Provider routes whose key this runner has. */
  routes: Set<string>;
  /** Seconds of work already queued there, so a busy runner gets less. */
  backlogS: number;
};

export type SplitResult = {
  byRunner: Map<string, string[]>;
  /** Estimated seconds of new work per runner (backlog not included). */
  loadS: Map<string, number>;
  unlaunchable: { key: string; reason: string }[];
};

/**
 * Balance pairs across runners, longest first, each to the least-loaded runner that has the
 * provider key it needs (LPT scheduling). A pair is never given to two runners. A chained task
 * (task.depends_on) stays with its upstream for the same contestant, because it starts from
 * that run's scene.
 */
export function splitPairs(
  pairs: string[],
  targets: SplitTarget[],
  opts: {
    durationOf: (key: string) => number;
    routeOf: (contestant: string) => string;
    dependsOn: (task: string) => string | null;
    /**
     * Runner ids that hold the finished run a chained pair would start from, for a pair whose upstream is NOT in this
     * batch (e.g. an animated variant of an earlier run); null = no restriction. A pair whose upstream is in the batch
     * stays with it instead.
     */
    sourceRunners?: (key: string) => ReadonlySet<string> | null;
  },
): SplitResult {
  const unique = [...new Set(pairs)];
  const chosen = new Set(unique);
  // Units: a pair plus every selected pair chained onto it (same contestant).
  const root = (key: string): string => {
    let current = key;
    for (let hop = 0; hop < 20; hop++) {
      const { task, contestant } = parsePairKey(current);
      const upstream = opts.dependsOn(task);
      if (!upstream || !chosen.has(pairKey(upstream, contestant))) return current;
      current = pairKey(upstream, contestant);
    }
    return current;
  };
  const units = new Map<string, string[]>();
  for (const key of unique) {
    const head = root(key);
    units.set(head, [...(units.get(head) ?? []), key]);
  }
  const result = assignLongestFirst([...units.values()].map((keys) => ({
    items: keys,
    seconds: keys.reduce((total, key) => total + opts.durationOf(key), 0),
    route: opts.routeOf(parsePairKey(keys[0]).contestant),
    // Only the unit's head can lack an upstream in the batch; if it is chained, it must go where its source run is.
    only: opts.sourceRunners && opts.dependsOn(parsePairKey(keys[0]).task) ? opts.sourceRunners(keys[0]) ?? undefined : undefined,
  })), targets);
  return {
    byRunner: result.byRunner,
    loadS: result.loadS,
    unlaunchable: result.unassigned.flatMap((unit) => unit.items.map((key) => ({ key, reason: unit.reason }))),
  };
}

/**
 * LPT scheduling: units longest first, each to the least-loaded target that has its provider key.
 * On a tie the earlier target wins, so callers list the runner a job is already on first.
 */
function assignLongestFirst<T>(units: { items: T[]; seconds: number; route: string; only?: ReadonlySet<string> }[], targets: SplitTarget[]) {
  const load = new Map(targets.map((t) => [t.id, t.backlogS]));
  const loadS = new Map(targets.map((t) => [t.id, 0]));
  const byRunner = new Map<string, T[]>(targets.map((t) => [t.id, []]));
  const unassigned: { items: T[]; reason: string }[] = [];
  // Longest first; ties keep input order so the result is stable.
  const ordered = [...units].sort((a, b) => b.seconds - a.seconds);
  for (const unit of ordered) {
    const withKey = targets.filter((t) => t.routes.has(unit.route));
    const eligible = unit.only ? withKey.filter((t) => unit.only!.has(t.id)) : withKey;
    if (!eligible.length) {
      unassigned.push({ items: unit.items, reason: !targets.length ? "no runner chosen"
        : !withKey.length ? `no chosen runner has the ${unit.route} key`
        : "no chosen runner holds the finished run it starts from" });
      continue;
    }
    const best = eligible.reduce((a, b) => ((load.get(b.id) ?? 0) < (load.get(a.id) ?? 0) ? b : a));
    byRunner.get(best.id)!.push(...unit.items);
    load.set(best.id, (load.get(best.id) ?? 0) + unit.seconds);
    loadS.set(best.id, (loadS.get(best.id) ?? 0) + unit.seconds);
  }
  return { byRunner, loadS, unassigned };
}

/** Estimated seconds left in a queue: the running eval's remainder plus every waiting eval. */
export function queueBacklogS(
  queue: { running: QueueJob | null; pending: QueueJob[] } | null | undefined,
  durationOf: (key: string) => number,
  now: number = Date.now(),
  skip: (job: QueueJob) => boolean = () => false,
): number {
  if (!queue) return 0;
  let total = 0;
  const running = queue.running;
  if (running && isEval(running) && running.task) {
    const started = running.started_iso ? Date.parse(running.started_iso) : now;
    total += Math.max(60, durationOf(pairKey(running.task, running.contestant)) - (now - started) / 1000);
  }
  for (const job of queue.pending) {
    if (isEval(job) && job.task && !skip(job)) total += durationOf(pairKey(job.task, job.contestant));
  }
  return total;
}

export type SpreadPlan = {
  /** Jobs that go to another runner, queued there before they leave the source. */
  moves: Move[];
  /** Waiting evals that stay where they are, with the reason when it isn't simply balance. */
  stays: { job: QueueJob; reason: string | null }[];
  /** Estimated seconds of this queue's waiting evals each chosen runner ends up with. */
  shareS: Map<string, number>;
  /** Waiting jobs that can't move at all: chained steps and non-eval jobs. */
  fixed: QueueJob[];
  /** The source's own work that stays whatever happens: its running eval and its fixed jobs. */
  sourceBacklogS: number;
};

/**
 * Spread one runner's waiting evals (queued any way, not only by a distributed launch) over the chosen
 * runners, duration-balanced, each only to a runner with its provider key. Chained and non-eval jobs
 * stay; when the source is among the targets it wins ties, so nothing moves without a gain.
 */
export function planSpread(
  source: { runnerId: string; running: QueueJob | null; pending: QueueJob[] },
  targets: SplitTarget[],
  opts: { durationOf: (key: string) => number; routeOf: (contestant: string) => string; now?: number },
): SpreadPlan {
  const movable = movableJobs({ runnerId: source.runnerId, reachable: true, paused: false, running: 0, pending: source.pending, routes: null }, () => true);
  const movableIds = new Set(movable.map((job) => job.id));
  const fixed = source.pending.filter((job) => !movableIds.has(job.id));
  const sourceBacklogS = queueBacklogS({ running: source.running, pending: fixed }, opts.durationOf, opts.now);
  const ordered = [...targets].sort((a, b) => (a.id === source.runnerId ? -1 : b.id === source.runnerId ? 1 : 0))
    .map((t) => (t.id === source.runnerId ? { ...t, backlogS: sourceBacklogS } : t));
  const result = assignLongestFirst(movable.map((job) => ({
    items: [job],
    seconds: opts.durationOf(pairKey(job.task, job.contestant)),
    route: opts.routeOf(job.contestant),
  })), ordered);
  const moves: Move[] = [];
  const stays: SpreadPlan["stays"] = [];
  for (const [runnerId, jobs] of result.byRunner) {
    for (const job of jobs) {
      if (runnerId === source.runnerId) stays.push({ job, reason: null });
      else moves.push({ job, from: source.runnerId, to: runnerId });
    }
  }
  for (const unit of result.unassigned) for (const job of unit.items) stays.push({ job, reason: unit.reason });
  // Queue order: moves and stays listed as the source queue had them.
  const position = new Map(source.pending.map((job, index) => [job.id, index]));
  moves.sort((a, b) => (position.get(a.job.id) ?? 0) - (position.get(b.job.id) ?? 0));
  stays.sort((a, b) => (position.get(a.job.id) ?? 0) - (position.get(b.job.id) ?? 0));
  return { moves, stays, shareS: result.loadS, fixed, sourceBacklogS };
}

// --- Rebalancing --------------------------------------------------------------------------------

/** One runner's queue as the rebalancer sees it. */
export type RebalanceQueue = {
  runnerId: string;
  reachable: boolean;
  paused: boolean;
  running: number;
  pending: QueueJob[];
  /** Provider routes whose key this runner has; null = unknown, so it never receives a job. */
  routes: Set<string> | null;
};

export type Move = { job: QueueJob; from: string; to: string };

const isEval = (job: QueueJob) => !job.type || job.type === "eval";

/**
 * A waiting job may move only if it is a plain eval of the tracked batch: not running, not chained
 * to or from another job (after_job / depends_on / after), so moving it can't break a chain.
 */
export function movableJobs(queue: RebalanceQueue, inBatch: (job: QueueJob) => boolean): QueueJob[] {
  const referenced = new Set<string>();
  for (const job of queue.pending) {
    const extra = job as QueueJob & { after_job?: string | null; depends_on?: string[] | null; after?: string[] | null };
    if (extra.after_job) referenced.add(extra.after_job);
    for (const id of extra.depends_on ?? []) referenced.add(id);
    for (const id of extra.after ?? []) referenced.add(id);
  }
  return queue.pending.filter((job) => {
    const extra = job as QueueJob & { after_job?: string | null; depends_on?: string[] | null; after?: string[] | null };
    return job.status === "pending" && isEval(job) && inBatch(job)
      && !extra.after_job && !(extra.depends_on?.length) && !(extra.after?.length)
      && !referenced.has(job.id);
  });
}

/**
 * Moves that keep the runners busy: each idle runner (reachable, not paused, nothing running or
 * waiting) takes one job from the back of the busiest queue that still has work behind its
 * running job. Paused runners are left alone both ways: a pause is the operator's call.
 */
export function planMoves(
  queues: RebalanceQueue[],
  opts: { inBatch: (job: QueueJob) => boolean; routeOf: (contestant: string) => string },
): Move[] {
  const usable = queues.filter((q) => q.reachable && !q.paused);
  const idle = usable.filter((q) => q.running === 0 && q.pending.length === 0 && q.routes !== null);
  const spare = new Map(usable.map((q) => [q.runnerId, movableJobs(q, opts.inBatch)]));
  // Work left on a donor once it hands a job over; it must keep at least one thing to do.
  const work = new Map(usable.map((q) => [q.runnerId, q.running + q.pending.length]));
  const moves: Move[] = [];
  for (const receiver of idle) {
    const donors = usable
      .filter((q) => q.runnerId !== receiver.runnerId && (work.get(q.runnerId) ?? 0) >= 2)
      .sort((a, b) => (work.get(b.runnerId) ?? 0) - (work.get(a.runnerId) ?? 0));
    for (const donor of donors) {
      const jobs = spare.get(donor.runnerId) ?? [];
      // From the back: the job that would otherwise wait longest.
      const index = [...jobs].reverse().findIndex((job) => receiver.routes!.has(opts.routeOf(job.contestant)));
      if (index < 0) continue;
      const job = jobs[jobs.length - 1 - index];
      jobs.splice(jobs.length - 1 - index, 1);
      work.set(donor.runnerId, (work.get(donor.runnerId) ?? 0) - 1);
      moves.push({ job, from: donor.runnerId, to: receiver.runnerId });
      break;
    }
  }
  return moves;
}

/** What a move needs from the runners; each call is one request to one runner. */
export type MoveApi = {
  /** Queue the same task/contestant/mode on a runner; resolves the new job id. */
  enqueue: (runnerId: string, job: QueueJob) => Promise<string>;
  /** "removed", or "gone" when the runner no longer has it pending (started, or already moved). Throws on no answer. */
  removePending: (runnerId: string, jobId: string) => Promise<"removed" | "gone">;
  /** Is the job still waiting on that runner? Used when a removal got no clear answer. */
  isPending: (runnerId: string, jobId: string) => Promise<boolean>;
};

export type MoveOutcome =
  | { status: "moved"; newJobId: string }
  | { status: "skipped"; reason: string }
  | { status: "doubled"; reason: string };

/**
 * Move one waiting job without losing or doubling it: queue it on the new runner first, then take
 * it off the old one. If the old runner no longer has it waiting (it started, or another Eval Lab
 * page moved it first), the new copy is taken back off. Only when that take-back also fails can a
 * run happen twice, and the outcome says so.
 */
export async function moveJob(move: Move, api: MoveApi): Promise<MoveOutcome> {
  let newJobId: string;
  try {
    newJobId = await api.enqueue(move.to, move.job);
  } catch (error) {
    return { status: "skipped", reason: `could not queue on the new runner: ${error instanceof Error ? error.message : "no answer"}` };
  }
  let removal: "removed" | "gone";
  try {
    removal = await api.removePending(move.from, move.job.id);
  } catch {
    // No clear answer: look before deciding which copy to keep.
    let stillThere: boolean;
    try { stillThere = await api.isPending(move.from, move.job.id); }
    catch { stillThere = true; }
    removal = stillThere ? "gone" : "removed";
    if (stillThere) {
      // The old copy is still waiting, so the new one goes.
      return await takeBack(move, newJobId, api, "the old runner did not confirm the removal");
    }
  }
  if (removal === "removed") return { status: "moved", newJobId };
  return await takeBack(move, newJobId, api, "it already started or moved");
}

async function takeBack(move: Move, newJobId: string, api: MoveApi, why: string): Promise<MoveOutcome> {
  try {
    const result = await api.removePending(move.to, newJobId);
    if (result === "removed") return { status: "skipped", reason: why };
  } catch { /* fall through */ }
  return { status: "doubled", reason: `${move.job.task} · ${move.job.contestant} may run on both runners: ${why}, and the new copy could not be taken back` };
}

// --- Batch progress -----------------------------------------------------------------------------

/** A distributed launch, remembered so it can be shown and kept balanced as one unit. */
export type DistributedBatch = {
  id: string;
  createdIso: string;
  mode: string;
  runners: string[];
  /** pairKey -> runner id it was queued on (updated when a job moves). */
  assigned: Record<string, string>;
};

export type BatchRunnerProgress = { runnerId: string; done: number; failed: number; running: number; pending: number; etaS: number };
export type BatchProgress = { total: number; done: number; failed: number; running: number; pending: number; lost: number; etaS: number; perRunner: BatchRunnerProgress[]; finished: boolean };

type JobLike = QueueJob & { finished_iso?: string | null };

/** Lead time batchProgress allows before a batch's launch when matching its jobs. */
const BATCH_SINCE_SLACK_MS = 60_000;

/**
 * Per runner, the earliest moment whose finished jobs the given batches still need (each batch's
 * launch minus the slack batchProgress matches with). Queue reads ask for those jobs on top of the
 * few newest, so a trimmed answer never hides a batch's own results.
 */
export function batchDoneSince(batches: DistributedBatch[]): Record<string, string> {
  const since: Record<string, number> = {};
  for (const batch of batches) {
    const at = Date.parse(batch.createdIso) - BATCH_SINCE_SLACK_MS;
    if (!Number.isFinite(at)) continue;
    for (const id of new Set([...batch.runners, ...Object.values(batch.assigned)])) {
      if (!(id in since) || at < since[id]) since[id] = at;
    }
  }
  return Object.fromEntries(Object.entries(since).map(([id, at]) => [id, new Date(at).toISOString()]));
}

/**
 * Batch state from the runners' queues: each pair is found by task/contestant/mode among jobs
 * queued since the launch. ETA = the slowest runner's estimated remaining work.
 */
export function batchProgress(
  batch: DistributedBatch,
  queues: Record<string, { pending: QueueJob[]; running: QueueJob | null; done: QueueJob[] } | null>,
  durationOf: (key: string) => number,
  now: number = Date.now(),
  /** Finished runs, for jobs that fell off a queue's short done list (the console keeps 50). */
  runs: { id: string; task: string; contestant: string; mode: string; status: string }[] = [],
): BatchProgress {
  const since = Date.parse(batch.createdIso) - BATCH_SINCE_SLACK_MS;
  const fresh = (job: JobLike) => !job.enqueued_iso || Date.parse(job.enqueued_iso) >= since;
  const match = (job: JobLike, key: string) => {
    const { task, contestant } = parsePairKey(key);
    return isEval(job) && job.task === task && job.contestant === contestant && (job.mode || "full") === batch.mode && fresh(job);
  };
  const per = new Map<string, BatchRunnerProgress>(batch.runners.map((id) => [id, { runnerId: id, done: 0, failed: 0, running: 0, pending: 0, etaS: 0 }]));
  let lost = 0;
  for (const [key, runnerId] of Object.entries(batch.assigned)) {
    const row = per.get(runnerId) ?? { runnerId, done: 0, failed: 0, running: 0, pending: 0, etaS: 0 };
    per.set(runnerId, row);
    const queue = queues[runnerId];
    // Prefer the runner it is assigned to; a job can also sit elsewhere mid-move.
    const all = [runnerId, ...batch.runners.filter((id) => id !== runnerId)].map((id) => queues[id]).filter(Boolean) as NonNullable<typeof queue>[];
    const find = (pick: (q: NonNullable<typeof queue>) => JobLike[]) => all.flatMap(pick).find((job) => match(job, key));
    const seconds = durationOf(key);
    const running = find((q) => (q.running ? [q.running] : []));
    if (running) {
      row.running += 1;
      const started = running.started_iso ? Date.parse(running.started_iso) : now;
      row.etaS += Math.max(60, seconds - (now - started) / 1000);
      continue;
    }
    if (find((q) => q.pending)) { row.pending += 1; row.etaS += seconds; continue; }
    const done = find((q) => q.done);
    if (done) { if (done.status === "ok") row.done += 1; else row.failed += 1; continue; }
    const { task, contestant } = parsePairKey(key);
    const run = runs.find((r) => r.task === task && r.contestant === contestant && (r.mode || "full") === batch.mode
      && (runStartedMs(r.id) ?? 0) >= since);
    if (run) { if (run.status === "ok") row.done += 1; else row.failed += 1; continue; }
    if (queue) lost += 1; // the runner answered and has no trace of it
  }
  const perRunner = [...per.values()];
  const sum = (pick: (r: BatchRunnerProgress) => number) => perRunner.reduce((total, r) => total + pick(r), 0);
  const result = {
    total: Object.keys(batch.assigned).length,
    done: sum((r) => r.done), failed: sum((r) => r.failed), running: sum((r) => r.running), pending: sum((r) => r.pending),
    lost, etaS: Math.max(0, ...perRunner.map((r) => r.etaS)), perRunner,
  };
  return { ...result, finished: result.running === 0 && result.pending === 0 };
}

/** Run ids end in the start time, `…__20261129-120001` (runner local time). */
export function runStartedMs(runId: string): number | null {
  const match = /(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(runId);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  return new Date(y, mo - 1, d, h, mi, s).getTime();
}

export function formatEta(seconds: number): string {
  if (seconds < 90) return "under 2 min";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `≈ ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `≈ ${hours} h ${minutes % 60} min`;
}
