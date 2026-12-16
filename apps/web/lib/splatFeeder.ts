// User intent: a runner's passive splatting should also work through the runs that live only on this PC. The runner
// cannot reach in here, so this dev-server job uploads them (the same LAN seed as MAKE SPLAT); the runner's own
// passive splatting then finds them and makes the splats. Opt-in per runner, only while its passive splatting is on.
import "server-only";
import fs from "node:fs";
import path from "node:path";
import { loadRunnerConnectionById, loadRunnerRegistry, runnerConnectionFile } from "./runnerConnection";
import { runnerHeaders, safeRunId } from "./runnerPull";
import { upstreamRunnerUrl } from "./runnerProxy";
import { resolveRunsDir } from "./runsDir";
import { seedRun } from "./runSeed";
import { isLoopbackRunner, readRecord, type SyncRunner } from "./runSync";
import { getRunSyncStatus } from "./runSyncEngine";
import { getSplatController, splatRefusal } from "./splatControl";
import type { SplatFeedRunner, SplatFeedStatus } from "./splatFeederShared";
import { pinnedLanFetch } from "./syncTransport";

export const FEED_TICK_MS = 60_000;
/** A run this young may still be written by its post-steps. */
const SETTLE_MS = 10 * 60_000;
const RETRY_FAILED_MS = 30 * 60_000;
/** This many failures in a row is the link or the runner, not the runs: stop until the next tick. */
const MAX_FAILURES_IN_A_ROW = 3;
const SCAN_CACHE_MS = 30_000;

export type FeederDeps = {
  runsDir: () => string;
  settingsFile: () => string;
  loadRunner: (id: string) => SyncRunner | null;
  /** Is passive splatting switched on there? Throws when the runner cannot be asked. */
  passiveOn: (runner: SyncRunner) => Promise<boolean>;
  /** Run ids with a job queued or running on a console of this PC. */
  localJobs: () => Promise<Set<string>>;
  seed: (runner: SyncRunner, runId: string) => Promise<unknown>;
  /** Run ids a MAKE SPLAT / PROCESS click is sending right now. */
  claimed: () => Set<string>;
  /** Only the server that holds the run-sync lock sends, so two servers on one runs/ never upload side by side. */
  mayAct: () => boolean;
  now: () => number;
};

/** Finished runs only this PC has (no sync record: never made on, or sent to, a runner) that still lack a splat. */
export function feedCandidates(runsDir: string, now: number): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  const stamp = (id: string) => /(\d{8}-\d{6})$/.exec(id)?.[1] ?? "";
  return names
    .filter((name) => isFeedCandidate(runsDir, name, now))
    .sort((a, b) => stamp(b).localeCompare(stamp(a)) || a.localeCompare(b));
}

/** The whole rule for one run; asked again right before its upload, because a pass can last hours. */
function isFeedCandidate(runsDir: string, name: string, now: number): boolean {
  if (name.startsWith(".") || name.startsWith("_") || safeRunId(name) !== name) return false;
  const dir = path.join(runsDir, name);
  try {
    const metricsFile = path.join(dir, "metrics.json");
    if (now - fs.statSync(metricsFile).mtimeMs < SETTLE_MS) return false;
    // Animate variants ("<task>~animate") are video only: the runner never splats them.
    if (String((JSON.parse(fs.readFileSync(metricsFile, "utf8")) as { task?: unknown }).task ?? "").includes("~")) return false;
  } catch {
    return false;
  }
  // A splat folder means this PC has already started on it.
  return !readRecord(runsDir, name) && !fs.existsSync(path.join(dir, "splat")) && splatRefusal(runsDir, name) === null;
}

type Progress = { sent: number; sending: string | null; note: string | null; waiting: boolean };

export class SplatFeeder {
  private progress = new Map<string, Progress>();
  private failed = new Map<string, number>();
  private scan: { at: number; ids: string[] } | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: FeederDeps) {}

  enabledRunners(): string[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.deps.settingsFile(), "utf8")) as { runners?: unknown };
      return Array.isArray(raw.runners) ? raw.runners.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return []; // missing or damaged means off: never a surprise upload
    }
  }

  setEnabled(runnerId: string, enabled: boolean): void {
    const rest = this.enabledRunners().filter((id) => id !== runnerId);
    const file = this.deps.settingsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ runners: enabled ? [...rest, runnerId] : rest }, null, 2));
    this.of(runnerId).note = null;
    this.of(runnerId).waiting = false;
    this.failed.clear();
    if (enabled) void this.tick();
  }

  private of(runnerId: string): Progress {
    let p = this.progress.get(runnerId);
    if (!p) this.progress.set(runnerId, (p = { sent: 0, sending: null, note: null, waiting: false }));
    return p;
  }

  private candidates(fresh = false): string[] {
    const now = this.deps.now();
    if (fresh || !this.scan || now - this.scan.at > SCAN_CACHE_MS) this.scan = { at: now, ids: feedCandidates(this.deps.runsDir(), now) };
    return this.scan.ids;
  }

  status(runnerIds: string[]): SplatFeedStatus {
    const on = new Set(this.enabledRunners());
    const left = this.candidates().length;
    const runners = [...new Set([...runnerIds, ...on])].map((id): SplatFeedRunner => {
      const p = this.of(id);
      const enabled = on.has(id);
      const state = !enabled ? "off" : p.sending ? "sending" : p.waiting ? "waiting" : left === 0 ? "done" : "waiting";
      return { runner_id: id, enabled, state, left, sent: p.sent, sending: p.sending, note: p.note };
    });
    return { runners, left };
  }

  /** One pass: send everything sendable to the enabled runners. A pass already running is returned as is. */
  tick(): Promise<void> {
    return (this.running ??= this.pass().finally(() => (this.running = null)));
  }

  private async pass(): Promise<void> {
    if (!this.deps.mayAct()) return;
    for (const runnerId of this.enabledRunners()) {
      const p = this.of(runnerId);
      const runner = this.deps.loadRunner(runnerId);
      const wait = (note: string) => Object.assign(p, { note, waiting: true, sending: null });
      if (!runner) {
        wait("this runner is no longer registered");
        continue;
      }
      let failures = 0;
      for (const id of this.candidates(true)) {
        // Asked before every upload: either switch may have been turned off meanwhile.
        if (!this.enabledRunners().includes(runnerId)) break;
        if (this.deps.now() - (this.failed.get(id) ?? -Infinity) < RETRY_FAILED_MS) continue;
        try {
          if (!(await this.deps.passiveOn(runner))) {
            wait("passive splatting is off there; nothing is sent until it is on");
            break;
          }
        } catch (error) {
          wait(`cannot reach it: ${error instanceof Error ? error.message : "no answer"}`);
          break;
        }
        // Since the scan this PC may have splatted it, queued it, or started sending it somewhere else. Sending it
        // anyway would splat it twice, and the copy synced back would replace the local one.
        if ((await this.deps.localJobs()).has(id) || this.deps.claimed().has(id) || !isFeedCandidate(this.deps.runsDir(), id, this.deps.now())) continue;
        Object.assign(p, { sending: id, waiting: false });
        try {
          await this.deps.seed(runner, id);
          p.sent += 1;
          p.note = null;
          failures = 0;
        } catch (error) {
          this.failed.set(id, this.deps.now());
          p.note = `${id}: ${error instanceof Error ? error.message : "upload failed"}`;
          if (++failures >= MAX_FAILURES_IN_A_ROW) {
            wait(p.note);
            break;
          }
        }
      }
      p.sending = null;
      this.scan = null;
    }
  }
}

export function defaultFeederDeps(): FeederDeps {
  const get = async (connection: SyncRunner["connection"], parts: string[]) => {
    const response = await fetch(upstreamRunnerUrl(parts, "", connection), {
      headers: runnerHeaders(connection) as Record<string, string> | undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json() as Promise<Record<string, unknown>>;
  };
  return {
    runsDir: resolveRunsDir,
    settingsFile: () => path.join(path.dirname(runnerConnectionFile()), "splat-feed.json"),
    loadRunner: (id) => {
      const connection = loadRunnerConnectionById(id);
      return connection && !isLoopbackRunner(connection) ? { id, name: id, connection } : null;
    },
    passiveOn: async (runner) => (await get(runner.connection, ["api", "splat-backfill"])).enabled === true,
    localJobs: async () => {
      const ids = new Set<string>();
      for (const entry of loadRunnerRegistry()) {
        const connection = loadRunnerConnectionById(entry.id);
        if (!connection || !isLoopbackRunner(connection)) continue;
        try {
          const queue = (await get(connection, ["api", "queue"])) as { running_jobs?: { run_id?: string }[]; pending?: { run_id?: string }[] };
          for (const job of [...(queue.running_jobs ?? []), ...(queue.pending ?? [])]) if (job.run_id) ids.add(job.run_id);
        } catch {
          // no console running here: nothing can be busy with a run
        }
      }
      return ids;
    },
    seed: (runner, runId) => seedRun(runner, runId, { runsDir: resolveRunsDir(), fetchImpl: fetch, lanFetch: pinnedLanFetch, now: Date.now }),
    claimed: () => new Set(getSplatController().status().entries.filter((e) => e.state === "waiting" || e.state === "seeding").map((e) => e.run_id)),
    mayAct: () => getRunSyncStatus().engine === "running",
    now: Date.now,
  };
}

type Holder = { __benchSplatFeeder?: SplatFeeder; __benchSplatFeederTimer?: ReturnType<typeof setInterval> };
const holder = globalThis as unknown as Holder;

export function getSplatFeeder(): SplatFeeder {
  return (holder.__benchSplatFeeder ??= new SplatFeeder(defaultFeederDeps()));
}

/** The one background timer of this server process. */
export function startSplatFeeder(): void {
  if (holder.__benchSplatFeederTimer) clearInterval(holder.__benchSplatFeederTimer);
  holder.__benchSplatFeederTimer = setInterval(() => void getSplatFeeder().tick().catch(() => {}), FEED_TICK_MS);
  holder.__benchSplatFeederTimer.unref?.();
}
