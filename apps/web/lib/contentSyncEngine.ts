// User intent: edits to tasks/ and harness/contestants.yaml on the dev PC reach every online runner
// within seconds (offline ones catch up on reconnect), and Eval Lab can show each runner's content
// state and code drift. One engine per primary checkout, started with the dev server.
import "server-only";
import fs from "node:fs";
import path from "node:path";
import type { ContentDiff, ContentState, FleetStatus, Relation, RunnerFleetStatus, UpdateState } from "./contentSyncTypes";
import {
  ConsoleDownError, diffEntries, readLocalContent, syncRunnerContent, type ContentSyncResult, type LocalContent, type RemoteContent,
} from "./runnerContent";
import { loadRunnerRegistry, type RunnerConnection, type RunnerEntry } from "./runnerConnection";
import { PROXY_HEADERS_TIMEOUT_MS, upstreamRunnerUrl, runnerEnabled } from "./runnerProxy";
import { RunnerUnreachableError, runnerHeaders } from "./runnerPull";
import {
  cargoBumpWarning, defaultGit, loadRunnerPaths, masterInfo, relationTo, shippedPaths, updateState, type Git,
} from "./runnerDrift";
import { hubRunnersUrl, isLoopbackRunner } from "./runSync";
import { createEngineLock, LOCK_HEARTBEAT_MS, type EngineLock } from "./syncLock";
import { defaultRepoRoot } from "./repoRoot";

export const DEBOUNCE_MS = 1_500;
export const MAX_WAIT_MS = 10_000;
export const HUB_POLL_MS = 15_000;
export const CONTENT_TICK_MS = 60_000;
export const MIN_PUT_GAP_MS = 5_000;
export const BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
const RECENT_PUBLISH_MS = 15 * 60_000;

export type WatchFn = (onChange: (relPath: string) => void) => { close(): void };

export type EngineDeps = {
  repoRoot: string;
  loadRegistry?: () => RunnerEntry[];
  fetchImpl?: typeof fetch;
  watch?: WatchFn;
  now?: () => number;
  git?: Git;
  lock?: EngineLock;
};

type HubInfo = {
  runners: Map<string, { online: boolean; agent_version: string | null }> | null;
  latest: { version: string | null; package_revision: string | null } | null;
  /** Set when latest.json could not be read (a 404 is not an error: the hub just publishes nothing yet). */
  latestError: string | null;
};

type Slot = {
  state: ContentState;
  hubOnline: boolean | null;
  unreachable: boolean;
  consoleDown: boolean;
  lastPushedHash: string | null;
  inflight: Promise<ContentSyncResult> | null;
  again: boolean;
  backoffUntil: number;
  failures: number;
  lastPutAt: number;
  remoteHash: string | null;
  files: number | null;
  remoteEntries: Record<string, string> | null;
  lastSyncIso: string | null;
  lastResult: { written: string[]; deleted: string[] } | null;
  lastError: string | null;
  packageRevision: string | null;
  packageDirty: boolean | null;
  relation: Relation;
  agentVersion: string | null;
  queue: { running: number; pending: number } | null;
};

const newSlot = (): Slot => ({
  state: "unknown", hubOnline: null, unreachable: false, consoleDown: false, lastPushedHash: null, inflight: null,
  again: false, backoffUntil: 0, failures: 0, lastPutAt: 0, remoteHash: null, files: null, remoteEntries: null,
  lastSyncIso: null, lastResult: null, lastError: null, packageRevision: null, packageDirty: null,
  relation: { kind: "unknown" }, agentVersion: null, queue: null,
});

/** Watch tasks/ and harness/ under `repoRoot`; reports POSIX paths relative to it. */
export function fsWatch(repoRoot: string): WatchFn {
  return (onChange) => {
    const watchers = new Set<fs.FSWatcher>();
    let closed = false;
    const arm = (dir: string) => {
      const full = path.join(repoRoot, dir);
      if (closed || !fs.existsSync(full)) return;
      try {
        const w = fs.watch(full, { recursive: true }, (_event, filename) => {
          if (filename) onChange(`${dir}/${String(filename).replace(/\\/g, "/")}`);
        });
        watchers.add(w);
        // An unhandled FSWatcher error would crash the dev server: log, drop it, and re-arm shortly.
        w.on("error", (error) => {
          console.warn(`content-sync watcher for ${dir}/ failed: ${error.message}`);
          watchers.delete(w);
          try { w.close(); } catch { /* already closed */ }
          const t = setTimeout(() => arm(dir), 1000);
          t.unref?.();
        });
      } catch {
        /* recursive watching unsupported here: the 60 s tick still catches changes */
      }
    };
    for (const dir of ["tasks", "harness"]) arm(dir);
    return { close: () => { closed = true; watchers.forEach((w) => w.close()); watchers.clear(); } };
  };
}

/** A change under tasks/ (not _fetched) or harness/contestants.yaml. */
export function isWatchedPath(rel: string): boolean {
  const p = rel.replace(/\\/g, "/");
  if (p === "harness/contestants.yaml") return true;
  return p.startsWith("tasks/") && !p.split("/").includes("_fetched");
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class ContentSyncEngine {
  readonly moduleId = MODULE_ID;
  private state: "running" | "standby" = "standby";
  private readonly lock: EngineLock;
  private readonly slots = new Map<string, Slot>();
  private readonly hubs = new Map<string, HubInfo>();
  private local: LocalContent | null = null;
  private localChangedIso: string | null = null;
  private master: { revision: string | null; cargo_version: string | null } = { revision: null, cargo_version: null };
  private hubRelation: Relation = { kind: "unknown" };
  private cargoWarning: string | null = null;
  private syncedTotal = 0;
  private lastPublishAt = 0;
  private watcher: { close(): void } | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private maxWait: ReturnType<typeof setTimeout> | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private cycling = false;
  private kickPending = false;
  private stopped = false;
  private readonly git: Git;
  private readonly now: () => number;

  constructor(private readonly deps: EngineDeps) {
    this.lock = deps.lock ?? createEngineLock(path.join(deps.repoRoot, ".runner"), { now: deps.now, name: "content-sync.lock" });
    this.git = deps.git ?? defaultGit(deps.repoRoot);
    this.now = deps.now ?? Date.now;
  }

  engineState(): "running" | "standby" {
    return this.state;
  }

  start(): void {
    this.stopped = false;
    this.tryAcquire();
    const poll = setInterval(() => void this.hubPoll(), HUB_POLL_MS);
    const tick = setInterval(() => void this.tick(), CONTENT_TICK_MS);
    const beat = setInterval(() => this.beat(), LOCK_HEARTBEAT_MS);
    for (const t of [poll, tick, beat]) t.unref?.();
    this.timers = [poll, tick, beat];
    if (this.state === "running") void this.tick();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.debounce) clearTimeout(this.debounce);
    if (this.maxWait) clearTimeout(this.maxWait);
    this.debounce = this.maxWait = null;
    this.watcher?.close();
    this.watcher = null;
    this.state = "standby";
    try { this.lock.release(); } catch { /* a stale lock is taken over after 60 s */ }
  }

  private tryAcquire(): void {
    if (this.state === "running") return;
    if (this.lock.acquire() === "owner") {
      this.state = "running";
      this.watcher?.close();
      this.watcher = (this.deps.watch ?? fsWatch(this.deps.repoRoot))((rel) => this.onFsEvent(rel));
    } else {
      this.state = "standby";
    }
  }

  private beat(): void {
    if (this.state !== "running") return;
    let ok = false;
    try { ok = this.lock.heartbeat(); } catch { ok = false; }
    if (!ok) {
      this.state = "standby";
      this.watcher?.close();
      this.watcher = null;
    }
  }

  // --- watcher -> debounce -> push -----------------------------------------------------------

  private onFsEvent(rel: string): void {
    if (this.stopped || !isWatchedPath(rel)) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.flush(), DEBOUNCE_MS);
    this.debounce.unref?.();
    if (!this.maxWait) {
      this.maxWait = setTimeout(() => this.flush(), MAX_WAIT_MS);
      this.maxWait.unref?.();
    }
  }

  private flush(): void {
    if (this.debounce) clearTimeout(this.debounce);
    if (this.maxWait) clearTimeout(this.maxWait);
    this.debounce = this.maxWait = null;
    if (this.stopped || this.state !== "running") return;
    void this.pushChanges();
  }

  private readLocal(): LocalContent {
    const next = readLocalContent(this.deps.repoRoot);
    if (!this.local || this.local.hash !== next.hash) this.localChangedIso = new Date(this.now()).toISOString();
    this.local = next;
    return next;
  }

  private async pushChanges(): Promise<void> {
    let local: LocalContent;
    try { local = this.readLocal(); } catch { return; }
    // A new local hash is a reason to retry even runners that were backing off.
    for (const slot of this.slots.values()) if (slot.lastPushedHash !== local.hash) slot.backoffUntil = 0;
    if (!this.hubsKnown()) await this.refreshHubs();
    await Promise.all(this.runners().filter((r) => this.canReach(r)).map((r) => this.syncRunner(r, false)));
    void this.refreshDrift();
  }

  // --- runner enumeration ----------------------------------------------------------------------

  private runners(): Array<{ id: string; name: string; connection: RunnerConnection }> {
    let registry: RunnerEntry[] = [];
    try { registry = (this.deps.loadRegistry ?? loadRunnerRegistry)(); } catch { /* none */ }
    return registry
      .map((e) => ({ id: e.id, name: e.name, connection: { url: e.url, token: e.token, source: e.source } as RunnerConnection }))
      .filter((r) => !isLoopbackRunner(r.connection));
  }

  private slot(id: string): Slot {
    let s = this.slots.get(id);
    if (!s) { s = newSlot(); this.slots.set(id, s); }
    return s;
  }

  private hubKey(c: RunnerConnection): string | null {
    const h = hubRunnersUrl(c);
    return h ? h.url.origin + h.url.pathname : null;
  }

  private hubsKnown(): boolean {
    const keys = this.runners().map((r) => this.hubKey(r.connection)).filter((k): k is string => !!k);
    return keys.every((k) => this.hubs.has(k));
  }

  /** The hub flag only hints (it lags a shutdown); unknown or unlisted means "try". */
  private canReach(r: { id: string; connection: RunnerConnection }): boolean {
    return this.slot(r.id).hubOnline !== false;
  }

  private async getJson(url: URL, connection: RunnerConnection): Promise<{ status: number; body: unknown; text: string }> {
    const res = await (this.deps.fetchImpl ?? fetch)(url, {
      headers: runnerHeaders(connection), cache: "no-store", signal: AbortSignal.timeout(PROXY_HEADERS_TIMEOUT_MS),
    });
    let text = "";
    try { text = await res.text(); } catch { /* unreadable */ }
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, text };
  }

  /** One /api/runners and one /updates/latest.json per hub. Returns the ids that flipped offline -> online. */
  private async refreshHubs(): Promise<string[]> {
    const flips: string[] = [];
    const byHub = new Map<string, Array<{ id: string; connection: RunnerConnection }>>();
    for (const r of this.runners()) {
      const key = this.hubKey(r.connection);
      if (key) byHub.set(key, [...(byHub.get(key) ?? []), r]);
    }
    await Promise.all([...byHub.entries()].map(async ([key, rs]) => {
      const hub = hubRunnersUrl(rs[0].connection)!;
      const previous = this.hubs.get(key);
      const info: HubInfo = { runners: null, latest: null, latestError: null };
      try {
        const { status, body } = await this.getJson(hub.url, rs[0].connection);
        if (status === 200 && Array.isArray(body)) {
          info.runners = new Map();
          for (const e of body as Array<{ id?: unknown; online?: unknown; agent_version?: unknown }>) {
            if (typeof e?.id === "string") {
              info.runners.set(e.id, { online: e.online === true, agent_version: typeof e.agent_version === "string" ? e.agent_version : null });
            }
          }
        }
      } catch { /* hub unreachable: leave runners unknown */ }
      try {
        const latest = new URL(hub.url);
        latest.pathname = latest.pathname.replace(/\/api\/runners$/, "/updates/latest.json");
        const { status, body } = await this.getJson(latest, rs[0].connection);
        if (status === 200 && body && typeof body === "object") {
          const b = body as { version?: unknown; package_revision?: unknown };
          info.latest = {
            version: typeof b.version === "string" ? b.version : null,
            package_revision: typeof b.package_revision === "string" ? b.package_revision : null,
          };
        } else if (status !== 404) {
          throw new Error(`latest.json answered ${status}`);
        }
      } catch {
        // A failed read must not look like "nothing published": keep the last known revision.
        info.latest = previous?.latest ?? null;
        info.latestError = previous?.latest ? "hub latest.json unreachable; showing the last known revision" : "hub latest.json unreachable";
      }
      this.hubs.set(key, info);
      for (const r of rs) {
        const slot = this.slot(r.id);
        const entry = info.runners?.get(hubRunnersUrl(r.connection)!.runnerId);
        const before = slot.hubOnline;
        slot.hubOnline = info.runners ? (entry ? entry.online : false) : slot.hubOnline;
        slot.agentVersion = entry?.agent_version ?? slot.agentVersion;
        if (before === false && slot.hubOnline === true) {
          slot.unreachable = false;
          slot.backoffUntil = 0;
          flips.push(r.id);
        }
        if (slot.hubOnline === false) slot.state = slot.state === "syncing" ? "syncing" : "offline";
      }
    }));
    return flips;
  }

  private async hubPoll(): Promise<void> {
    if (this.stopped || this.state !== "running") return;
    const flips = await this.refreshHubs();
    const todo = this.runners().filter((r) => flips.includes(r.id));
    await Promise.all(todo.map((r) => this.syncRunner(r, false)));
    await this.refreshDrift();
  }

  // --- sync -----------------------------------------------------------------------------------

  /**
   * Single-flight sync of one runner. `manual` ignores backoff and the min gap (launch / SYNC).
   * Background callers go through `syncRunner`, which swallows failures into the slot state.
   */
  syncNow(id: string, connection: RunnerConnection): Promise<ContentSyncResult> {
    return this.run(id, connection, true);
  }

  private async syncRunner(r: { id: string; connection: RunnerConnection }, force: boolean): Promise<void> {
    try { await this.run(r.id, r.connection, false, force); } catch { /* recorded in the slot */ }
  }

  private run(id: string, connection: RunnerConnection, manual: boolean, force = false): Promise<ContentSyncResult> {
    const slot = this.slot(id);
    if (slot.inflight) {
      slot.again = true;
      return slot.inflight;
    }
    const p = this.doSync(id, connection, slot, manual, force).finally(() => {
      slot.inflight = null;
      if (slot.again) {
        slot.again = false;
        if (!this.stopped) void this.run(id, connection, false, false).catch(() => {});
      }
    });
    slot.inflight = p;
    return p;
  }

  private async doSync(id: string, connection: RunnerConnection, slot: Slot, manual: boolean, force: boolean): Promise<ContentSyncResult> {
    const local = this.readLocal();
    if (!manual) {
      if (this.now() < slot.backoffUntil) return { synced: false, hash: local.hash, files: local.files.length, runner: connection.url };
      if (!force && slot.lastPushedHash === local.hash) return { synced: false, hash: local.hash, files: local.files.length, runner: connection.url };
      const gap = slot.lastPutAt + MIN_PUT_GAP_MS - this.now();
      if (gap > 0 && slot.lastPushedHash !== local.hash) await new Promise<void>((resolve) => { const t = setTimeout(resolve, gap); t.unref?.(); });
    }
    slot.state = "syncing";
    try {
      const result = await syncRunnerContent({
        fetchImpl: this.deps.fetchImpl ?? fetch, connection, repoRoot: this.deps.repoRoot, local: this.local ?? local,
        onRemote: (remote: RemoteContent) => {
          slot.remoteHash = remote.hash;
          slot.files = remote.files;
          slot.remoteEntries = remote.entries ?? slot.remoteEntries;
          slot.packageRevision = remote.package_revision;
          slot.packageDirty = remote.package_dirty;
        },
      });
      slot.state = "in_sync";
      slot.unreachable = false;
      slot.consoleDown = false;
      slot.lastError = null;
      slot.failures = 0;
      slot.backoffUntil = 0;
      slot.lastPushedHash = result.hash;
      slot.remoteHash = result.hash;
      slot.files = result.files;
      slot.remoteEntries = local.entries;
      if (result.synced) {
        slot.lastPutAt = this.now();
        slot.lastSyncIso = new Date(this.now()).toISOString();
        slot.lastResult = { written: result.written ?? [], deleted: result.deleted ?? [] };
        this.syncedTotal += 1;
      }
      return result;
    } catch (error) {
      this.fail(slot, error);
      throw error;
    }
  }

  private fail(slot: Slot, error: unknown): void {
    slot.lastError = message(error);
    slot.failures += 1;
    slot.backoffUntil = this.now() + BACKOFF_MS[Math.min(slot.failures - 1, BACKOFF_MS.length - 1)];
    if (error instanceof RunnerUnreachableError) {
      slot.state = "offline";
      slot.unreachable = true;
    } else if (error instanceof ConsoleDownError) {
      slot.state = "unknown";
      slot.consoleDown = true;
    } else {
      slot.state = "failed";
    }
  }

  // --- cycles ---------------------------------------------------------------------------------

  /** SYNC NOW for everything: clear backoff, run a full cycle, return at once. */
  kick(): void {
    for (const s of this.slots.values()) s.backoffUntil = 0;
    if (this.cycling) this.kickPending = true;
    else void this.tick();
  }

  /** The caller published: an update is about to land, so a downed console reads as "applying". */
  notePublished(): void {
    this.lastPublishAt = this.now();
    this.kick();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.state !== "running") {
      this.tryAcquire();
      if (this.engineState() !== "running") return;
    }
    if (this.cycling) return;
    this.cycling = true;
    try {
      do {
        this.kickPending = false;
        try { this.readLocal(); } catch { /* keep the previous snapshot */ }
        await this.refreshHubs();
        await Promise.all(this.runners().filter((r) => this.canReach(r)).map((r) => this.syncRunner(r, true)));
        await this.refreshDrift();
      } while (this.kickPending && !this.stopped);
    } finally {
      this.cycling = false;
    }
  }

  private async refreshDrift(): Promise<void> {
    try {
      this.master = await masterInfo(this.git);
      const paths = shippedPaths(loadRunnerPaths(this.deps.repoRoot));
      const hub = this.primaryHub();
      this.hubRelation = hub?.latest ? await relationTo(this.git, hub.latest.package_revision, paths, this.master.revision) : { kind: "unknown" };
      this.cargoWarning = hub?.latest
        ? await cargoBumpWarning(this.git, hub.latest.package_revision, hub.latest.version, this.master.cargo_version)
        : null;
      for (const r of this.runners()) {
        const slot = this.slot(r.id);
        slot.relation = await relationTo(this.git, slot.packageRevision, paths, this.master.revision);
        if (this.canReach(r) && !slot.unreachable) await this.readQueue(r, slot);
      }
    } catch { /* drift is advisory */ }
  }

  private async readQueue(r: { connection: RunnerConnection }, slot: Slot): Promise<void> {
    try {
      const { status, body, text } = await this.getJson(upstreamRunnerUrl(["api", "queue"], "?done=0", r.connection), r.connection);
      if (status === 200 && body && typeof body === "object") {
        const b = body as { running_jobs?: unknown[]; running?: unknown; pending?: unknown[] };
        const running = Array.isArray(b.running_jobs) ? b.running_jobs.length : b.running ? 1 : 0;
        slot.queue = { running, pending: Array.isArray(b.pending) ? b.pending.length : 0 };
        slot.consoleDown = false;
      } else if (status === 502 && text.includes("console unreachable")) {
        slot.consoleDown = true;
      }
    } catch { /* queue is advisory */ }
  }

  private primaryHub(): HubInfo | null {
    for (const r of this.runners()) {
      const key = this.hubKey(r.connection);
      const info = key ? this.hubs.get(key) : undefined;
      if (info) return info;
    }
    return null;
  }

  // --- status ---------------------------------------------------------------------------------

  status(): FleetStatus {
    const localHash = this.local?.hash ?? "";
    const hub = this.primaryHub();
    const hubRev = hub?.latest?.package_revision ?? null;
    const rel = this.hubRelation;
    const runners: RunnerFleetStatus[] = this.runners().map((r) => {
      const s = this.slot(r.id);
      const online: boolean | null = s.unreachable ? false : s.hubOnline;
      let state: ContentState = s.state;
      if (state !== "syncing") {
        if (online === false) state = "offline";
        else if (state === "in_sync" && s.remoteHash && localHash && s.remoteHash !== localHash) state = "stale";
      }
      // The diff comes from the runner's reported entries (the hash check), so STALE and FAILED can say what differs.
      const diff = this.local && s.remoteEntries && (state === "stale" || state === "failed") ? diffEntries(this.local.entries, s.remoteEntries) : null;
      const update: UpdateState = updateState({
        online, consoleDown: s.consoleDown, runnerRev: s.packageRevision, hubRev, queue: s.queue,
        recentPublish: this.now() - this.lastPublishAt < RECENT_PUBLISH_MS && this.lastPublishAt > 0,
      });
      return {
        id: r.id, name: r.name, online,
        content: {
          state, local_hash: localHash, remote_hash: s.remoteHash, files: s.files, diff,
          last_sync_iso: s.lastSyncIso, last_result: s.lastResult, last_error: s.lastError,
          next_retry_iso: s.backoffUntil > this.now() ? new Date(s.backoffUntil).toISOString() : null,
        },
        code: {
          package_revision: s.packageRevision, package_dirty: s.packageDirty, relation: s.relation,
          agent_version: s.agentVersion, update, queue: s.queue,
        },
      };
    });
    return {
      engine: this.state, engine_why: this.state === "standby" ? "another dev server owns content sync" : null,
      local: { hash: localHash, files: this.local?.files.length ?? 0, changed_iso: this.localChangedIso },
      master: this.master,
      hub: hub
        ? {
          package_revision: hubRev, version: hub.latest?.version ?? null, relation: rel,
          publish_available: !hub.latest || ["behind", "diverged", "unknown", "unknown_revision"].includes(rel.kind),
          cargo_bump_warning: this.cargoWarning, latest_error: hub.latestError,
        }
        : null,
      runners, content_synced_total: this.syncedTotal,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Process-wide instance (globalThis so an HMR-reevaluated module can stop the old one).
// ---------------------------------------------------------------------------------------------

const MODULE_ID = Symbol("content-sync-engine-module");
type Holder = { __benchContentSyncEngine?: ContentSyncEngine };
const holder = globalThis as unknown as Holder;

/** Why this process must not sync in the background, or null when it may. */
export function contentSyncOffReason(repoRoot = defaultRepoRoot()): string | null {
  if (!runnerEnabled()) return "runner mode is off (BENCH_DEV is not 1)";
  if (process.env.BENCH_CONTENT_SYNC === "1") return null;
  try {
    if (fs.statSync(path.join(repoRoot, ".git")).isDirectory()) return null;
  } catch { /* fall through */ }
  return "dev server runs from a worktree";
}

export function startContentSync(): ContentSyncEngine | null {
  holder.__benchContentSyncEngine?.stop();
  holder.__benchContentSyncEngine = undefined;
  if (contentSyncOffReason()) return null;
  const engine = new ContentSyncEngine({ repoRoot: defaultRepoRoot() });
  holder.__benchContentSyncEngine = engine;
  engine.start();
  return engine;
}

export function ensureContentSync(): ContentSyncEngine | null {
  return holder.__benchContentSyncEngine ?? startContentSync();
}

export function getContentSyncStatus(): FleetStatus {
  const why = contentSyncOffReason();
  const engine = why ? null : ensureContentSync();
  if (engine) return engine.status();
  return {
    engine: "off", engine_why: why, local: { hash: "", files: 0, changed_iso: null },
    master: { revision: null, cargo_version: null }, hub: null, runners: [], content_synced_total: 0,
  };
}

{
  const previous = holder.__benchContentSyncEngine;
  if (previous && previous.moduleId !== MODULE_ID) {
    const wasRunning = previous.engineState() === "running";
    previous.stop();
    holder.__benchContentSyncEngine = undefined;
    if (wasRunning) startContentSync();
  }
}
