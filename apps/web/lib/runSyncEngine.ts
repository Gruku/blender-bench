// User intent: a background engine in the dev server that keeps this PC's runs/ in step with every
// remote runner (60 s ticks plus SYNC NOW), exactly one per runs/ tree, replacing the button-and-tab
// pulls that froze Eval Lab. Dev only: it is off unless BENCH_DEV=1 and the runs dir is the primary's.
import "server-only";
import { loadRunnerRegistry, type RunnerEntry } from "./runnerConnection";
import { runnerEnabled } from "./runnerProxy";
import { EngineLostError, isLoopbackRunner, recoverSwaps, RunnerSyncer, type SyncContext, type SyncRunner } from "./runSync";
import type { RunSyncStatus, SyncEngineState } from "./runSyncTypes";
import { resolveRunsDir, syncAllowedFor } from "./runsDir";
import { createEngineLock, LOCK_HEARTBEAT_MS, type EngineLock } from "./syncLock";
import { pinnedLanFetch, type LanFetch } from "./syncTransport";

export const SYNC_TICK_MS = 60_000;

export type EngineDeps = {
  runsDir: string;
  loadRegistry?: () => RunnerEntry[];
  fetchImpl?: typeof fetch;
  lanFetch?: LanFetch;
  now?: () => number;
  lock?: EngineLock;
  tickMs?: number;
  heartbeatMs?: number;
  fsOps?: SyncContext["fsOps"];
  sleep?: SyncContext["sleep"];
};

export class SyncEngine {
  readonly moduleId = MODULE_ID;
  private state: SyncEngineState = "standby";
  private readonly lock: EngineLock;
  private readonly syncers = new Map<string, { key: string; syncer: RunnerSyncer }>();
  private readonly claims = new Map<string, string>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  private abort = new AbortController();
  private cycling = false;
  private cyclePromise: Promise<void> | null = null;
  private kickPending = false;
  private stopped = false;
  private lastCycle: string | null = null;

  constructor(private readonly deps: EngineDeps) {
    this.lock = deps.lock ?? createEngineLock(deps.runsDir, { now: deps.now });
  }

  engineState(): SyncEngineState {
    return this.state;
  }

  start(): void {
    this.stopped = false;
    this.tryAcquire();
    const tickMs = this.deps.tickMs ?? SYNC_TICK_MS;
    this.tickTimer = setInterval(() => void this.tick(), tickMs);
    this.tickTimer.unref?.();
    this.beatTimer = setInterval(() => this.beat(), this.deps.heartbeatMs ?? LOCK_HEARTBEAT_MS);
    this.beatTimer.unref?.();
    if (this.state === "running") void this.tick();
  }

  /** Aborts at once; the lock is released only after the in-flight cycle has wound down. */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.beatTimer) clearInterval(this.beatTimer);
    this.tickTimer = this.beatTimer = null;
    this.abort.abort();
    this.state = "standby";
    const release = () => {
      try {
        this.lock.release();
      } catch {
        // best effort: a stale lock is taken over after 60 s
      }
    };
    if (!this.cyclePromise) {
      release();
      return Promise.resolve();
    }
    return this.cyclePromise.then(release, release);
  }

  /** SYNC NOW: retry everything immediately; returns at once. */
  kick(): void {
    for (const { syncer } of this.syncers.values()) syncer.clearBackoff();
    if (this.cycling) this.kickPending = true;
    else void this.tick();
  }

  status(): RunSyncStatus {
    return {
      engine: this.state,
      runners: [...this.syncers.values()].map(({ syncer }) => syncer.status()),
      last_cycle_iso: this.lastCycle,
    };
  }

  private tryAcquire(): void {
    if (this.state === "running") return;
    if (this.lock.acquire() === "owner") {
      this.abort = new AbortController();
      this.syncers.clear(); // syncers hold the previous abort signal; rebuild them on the next cycle
      try {
        recoverSwaps(this.deps.runsDir, this.deps.fsOps);
      } catch {
        // recovery is retried on the next start
      }
      this.state = "running";
    } else {
      this.state = "standby";
    }
  }

  private beat(): void {
    if (this.state !== "running") return;
    let ok = false;
    try {
      ok = this.lock.heartbeat();
    } catch {
      ok = false;
    }
    if (!ok) this.demote();
  }

  /** Lost the lock: stop touching runs/ at once; a later tick may win it back. */
  private demote(): void {
    this.abort.abort();
    this.state = "standby";
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.state !== "running") {
      this.tryAcquire();
      if (this.engineState() !== "running") return; // tryAcquire may have changed it
    }
    if (this.cycling) return;
    this.cycling = true;
    const loop = (async () => {
      do {
        this.kickPending = false;
        await this.runCycle();
      } while (this.kickPending && !this.stopped && this.engineState() === "running");
    })();
    this.cyclePromise = loop.catch(() => {});
    try {
      await loop;
    } finally {
      this.cycling = false;
      this.cyclePromise = null;
    }
  }

  private runners(): SyncRunner[] {
    const registry = (this.deps.loadRegistry ?? loadRunnerRegistry)();
    return registry
      .map((entry) => ({ id: entry.id, name: entry.name, connection: { url: entry.url, token: entry.token, source: entry.source } }))
      .filter((runner) => !isLoopbackRunner(runner.connection)); // a loopback console shares this runs/
  }

  private async runCycle(): Promise<void> {
    let runners: SyncRunner[];
    try {
      runners = this.runners();
    } catch {
      return;
    }
    const ids = new Set(runners.map((r) => r.id));
    for (const id of [...this.syncers.keys()]) if (!ids.has(id)) this.syncers.delete(id);

    const ctx: SyncContext = {
      runsDir: this.deps.runsDir,
      fetchImpl: this.deps.fetchImpl ?? fetch,
      lanFetch: this.deps.lanFetch ?? pinnedLanFetch,
      now: this.deps.now ?? Date.now,
      stillOwner: () => this.state === "running" && this.lock.stillOwner(),
      claims: this.claims,
      signal: this.abort.signal,
      fsOps: this.deps.fsOps,
      sleep: this.deps.sleep,
    };
    const jobs = runners.map(async (runner) => {
      const key = `${runner.connection.url}\n${runner.connection.token}`;
      let slot = this.syncers.get(runner.id);
      if (!slot || slot.key !== key) {
        slot = { key, syncer: new RunnerSyncer(runner, ctx) };
        this.syncers.set(runner.id, slot);
      }
      try {
        await slot.syncer.cycle();
      } catch (error) {
        if (error instanceof EngineLostError) this.demote();
      }
    });
    await Promise.all(jobs);
    this.lastCycle = new Date().toISOString();
  }
}

// ---------------------------------------------------------------------------------------------
// Process-wide instance. Lives on globalThis so a re-evaluated module (HMR) can stop the old one.
// ---------------------------------------------------------------------------------------------

const MODULE_ID = Symbol("run-sync-engine-module");
type Holder = { __benchRunSyncEngine?: SyncEngine };
const holder = globalThis as unknown as Holder;

/** Whether this process should sync at all: dev mode, and the runs dir is the primary checkout's (or BENCH_SYNC=1). */
export function runSyncEligible(): boolean {
  return runnerEnabled() && syncAllowedFor(resolveRunsDir());
}

export function startRunSync(): SyncEngine | null {
  holder.__benchRunSyncEngine?.stop();
  holder.__benchRunSyncEngine = undefined;
  if (!runSyncEligible()) return null;
  const engine = new SyncEngine({ runsDir: resolveRunsDir() });
  holder.__benchRunSyncEngine = engine;
  engine.start();
  return engine;
}

/** Start lazily when a route is hit before instrumentation ran (or after an HMR reset). */
export function ensureRunSync(): SyncEngine | null {
  return holder.__benchRunSyncEngine ?? startRunSync();
}

export function kickRunSync(): boolean {
  const engine = ensureRunSync();
  if (!engine) return false;
  engine.kick();
  return true;
}

export function getRunSyncStatus(): RunSyncStatus {
  if (!runSyncEligible()) return { engine: "off", runners: [], last_cycle_iso: null };
  const engine = ensureRunSync();
  return engine ? engine.status() : { engine: "off", runners: [], last_cycle_iso: null };
}

// HMR: a freshly evaluated copy of this module replaces an engine built by the previous copy.
{
  const previous = holder.__benchRunSyncEngine;
  if (previous && previous.moduleId !== MODULE_ID) {
    const wasRunning = previous.engineState() === "running";
    previous.stop();
    holder.__benchRunSyncEngine = undefined;
    if (wasRunning) startRunSync();
  }
}
