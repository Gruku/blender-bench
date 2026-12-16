// User intent: finished runs on every remote runner land in this PC's runs/ on their own, fast over the
// LAN (pinned TLS) and through the hub only when it can stream — never freezing Eval Lab. This is the
// per-runner sync core (selection, resume, install, state); runSyncEngine.ts owns timers and the lock.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RunnerConnection } from "./runnerConnection";
import {
  DEFAULT_MAX_RUN_BYTES,
  DEFAULT_MAX_RUN_FILES,
  hashFile,
  isSafeRelPath,
  PULL_STAGING_DIRNAME,
  runnerHeaders,
  safeRunId,
  streamToFile,
  type RunManifest,
} from "./runnerPull";
import { upstreamRunnerUrl } from "./runnerProxy";
import type { RunnerSyncStatus } from "./runSyncTypes";
import { PinMismatchError, type LanFetch, type LanTarget } from "./syncTransport";
import { SYNC_DIRNAME } from "./syncLock";
import { isSyncablePath } from "./splatContract";

export const TICKET_HEADER = "X-Bench-Sync-Ticket";
const LAN_REPROBE_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 2_000;
const RUN_FAIL_BACKOFF_MS = 2 * 60_000;
const HUB_INFO_TTL_MS = 5 * 60_000;

export type SyncRunner = { id: string; name: string; connection: RunnerConnection };

export type SyncRecord = {
  runner_id: string;
  remote_fingerprint: string | null;
  local_fingerprint: string;
  synced_iso: string;
  via: "lan" | "hub";
  /** "swapping" = a directory swap was in flight; "retry" = the swap could not finish (files in use). */
  state: "settled" | "swapping" | "retry";
  /**
   * Set when the run was made elsewhere and uploaded to this runner (seeding): the paths that were
   * seeded. The runner holds only those plus its own job outputs, so a re-sync MERGES (never swaps the
   * directory, never overwrites a seeded path) and local edits are not a conflict.
   */
  seeded?: string[];
};

export type FsOps = { rename: (from: string, to: string) => void };

export type SyncContext = {
  runsDir: string;
  fetchImpl: typeof fetch;
  lanFetch: LanFetch;
  now: () => number;
  /** Re-reads the engine lock; false means another engine took over and we must not install. */
  stillOwner: () => boolean;
  /** run_id -> runner id currently downloading it (per-run lock across runners). */
  claims: Map<string, string>;
  signal?: AbortSignal;
  maxRunBytes?: number;
  maxRunFiles?: number;
  fsOps?: FsOps;
  sleep?: (ms: number) => Promise<void>;
};

export class EngineLostError extends Error {
  constructor() {
    super("sync engine lost its lock");
    this.name = "EngineLostError";
  }
}

/** The local copy changed while we were downloading: keep it, never swap it away. */
export class LocalChangedError extends Error {
  constructor(runId: string) {
    super(`${runId} changed locally during the download; kept the local copy (conflict)`);
    this.name = "LocalChangedError";
  }
}

/** Not a failure: the run cannot move right now and will be retried (e.g. LAN down, hub too old). */
export class DeferredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeferredError";
  }
}

// ---------------------------------------------------------------------------------------------
// Paths, records, fingerprints
// ---------------------------------------------------------------------------------------------

const syncDir = (runsDir: string) => path.join(runsDir, SYNC_DIRNAME);
const recordPath = (runsDir: string, id: string) => path.join(syncDir(runsDir), `${id}.json`);

export function readRecord(runsDir: string, id: string): SyncRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(recordPath(runsDir, id), "utf8")) as Partial<SyncRecord>;
    if (typeof parsed.runner_id !== "string") return null;
    return {
      runner_id: parsed.runner_id,
      remote_fingerprint: typeof parsed.remote_fingerprint === "string" ? parsed.remote_fingerprint : null,
      local_fingerprint: typeof parsed.local_fingerprint === "string" ? parsed.local_fingerprint : "",
      synced_iso: String(parsed.synced_iso ?? ""),
      via: parsed.via === "hub" ? "hub" : "lan",
      state: parsed.state === "swapping" || parsed.state === "retry" ? parsed.state : "settled",
      ...(Array.isArray(parsed.seeded) ? { seeded: parsed.seeded.filter((p): p is string => typeof p === "string") } : {}),
    };
  } catch {
    return null;
  }
}

export function writeRecord(runsDir: string, id: string, record: SyncRecord): void {
  const file = recordPath(runsDir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk(root, "");
  return out.sort();
}

/**
 * Regenerable outputs that backfills write next to a pulled run (web GLB companions, hero camera
 * sidecar, in-flight temp files). They are not operator edits, so they must not turn every later
 * runner-side change into a "conflict" that is never pulled.
 */
const DERIVED_FILES = new Set([
  "scene.web.glb",
  "scene.preview.web.glb",
  "scene.proxy.glb",
  "glb_optimize.json",
  "renders/camera.json",
]);
/** Per-frame PNG intermediates (renders/anim, renders/sweep_<slug>): only the .webm files are kept. */
export const isFrameIntermediate = (rel: string) => /^renders\/(anim|sweep_[^/]+)\/frame_\d+\.png$/.test(rel);
const isDerived = (rel: string) => DERIVED_FILES.has(rel) || rel.endsWith(".glb.tmp") || isFrameIntermediate(rel);

/**
 * sha1 over sorted (relpath, size, mtime_ns), skipping derived files. Only ever compared with the
 * local baseline this module recorded itself, never with the runner's fingerprint.
 */
export function localFingerprint(dir: string): string {
  const hash = createHash("sha1");
  for (const rel of walkFiles(dir)) {
    if (isDerived(rel)) continue;
    const stat = fs.statSync(path.join(dir, ...rel.split("/")), { bigint: true });
    hash.update(`${rel}\0${stat.size}\0${stat.mtimeNs}\n`);
  }
  return hash.digest("hex");
}

export const isPresent = (runsDir: string, id: string) => fs.existsSync(path.join(runsDir, id, "metrics.json"));
const isArchived = (runsDir: string, id: string) => fs.existsSync(path.join(runsDir, "_archive", id));

// ---------------------------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------------------------

// pending_jobs: jobs still queued/running on the runner for this run (eval post-steps, backfills).
export type RemoteRun = { run_id: string; fingerprint?: string | null; pending_jobs?: number };
export type Decision = "download" | "skip" | "conflict" | "reserved" | "pending";

/**
 * What to do with one remote run. Implicit tombstone: a settled record with no local run means the
 * operator deleted it, so it never comes back. Both sides changed -> conflict, never overwritten.
 * A run with pending jobs is not settled yet: it waits, so it syncs once, complete.
 */
export function decideRun(runsDir: string, runnerId: string, entry: RemoteRun): Decision {
  const id = safeRunId(entry.run_id);
  if (!id) return "reserved";
  if (typeof entry.pending_jobs === "number" && entry.pending_jobs > 0) return "pending";
  if (isArchived(runsDir, id)) return "skip";
  const record = readRecord(runsDir, id);
  const present = isPresent(runsDir, id);
  if (!present) {
    if (!record) return "download";
    if (record.state === "settled") return "skip";
    // A `retry` record with no local run and no preserved old copy means the operator deleted it.
    if (record.state === "retry") return fs.existsSync(path.join(syncDir(runsDir), `old-${id}`)) ? "download" : "skip";
    return "download";
  }
  if (!record) return "skip"; // local-only or legacy pull: not ours to overwrite
  if (record.runner_id !== runnerId) return "skip"; // owned by another runner's copy
  if (record.state === "swapping") return "download";
  const remoteFp = typeof entry.fingerprint === "string" ? entry.fingerprint : null;
  if (remoteFp === null || remoteFp === record.remote_fingerprint) return "skip";
  if (record.seeded) return "download"; // merge install never overwrites local files: nothing to conflict with
  const localUnchanged = localFingerprint(path.join(runsDir, id)) === record.local_fingerprint;
  return localUnchanged ? "download" : "conflict";
}

// ---------------------------------------------------------------------------------------------
// Startup recovery of interrupted directory swaps
// ---------------------------------------------------------------------------------------------

/** `.sync/old-<id>`: restore when runs/<id> is missing, delete otherwise. */
export function recoverSwaps(runsDir: string, fsOps: FsOps = fs_ops()): string[] {
  const dir = syncDir(runsDir);
  const restored: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return restored;
  }
  for (const name of entries) {
    if (!name.startsWith("old-")) continue;
    const id = name.slice(4);
    const old = path.join(dir, name);
    const target = path.join(runsDir, id);
    if (!safeRunId(id)) continue;
    if (!fs.existsSync(target)) {
      try {
        fsOps.rename(old, target);
        restored.push(id);
      } catch {
        // leave it; the next start retries
      }
    } else {
      fs.rmSync(old, { recursive: true, force: true });
    }
  }
  return restored;
}

const fs_ops = (): FsOps => ({ rename: (a, b) => fs.renameSync(a, b) });

// ---------------------------------------------------------------------------------------------
// Per-runner syncer
// ---------------------------------------------------------------------------------------------

type LanState = { target: LanTarget; ticket: string; expiresMs: number };

const enc = (segment: string) => encodeURIComponent(segment);

/** Hub /hub/r/<id> URLs carry the hub's own listing at <prefix>/api/runners; a direct console has no hub. */
export function hubRunnersUrl(connection: RunnerConnection): { url: URL; runnerId: string } | null {
  const base = new URL(connection.url);
  const match = /^(.*)\/r\/([^/]+)$/.exec(base.pathname.replace(/\/+$/, ""));
  if (!match) return null;
  base.pathname = `${match[1]}/api/runners`;
  base.search = "";
  return { url: base, runnerId: decodeURIComponent(match[2]) };
}

const isLoopbackHost = (host: string) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host.toLowerCase());

export function isLoopbackRunner(connection: RunnerConnection): boolean {
  try {
    return isLoopbackHost(new URL(connection.url).hostname);
  } catch {
    return false;
  }
}

export type LanLink = LanState;

/**
 * Ask the runner (through the hub, small request) for a LAN ticket and prove the pinned TLS listener
 * answers. `lan` is null with a human `why` when run bytes cannot move over the LAN right now. Shared by
 * run sync (downloads, ticket auth) and seeding (uploads, which use the runner token, not the ticket).
 */
export async function probeLan(
  connection: RunnerConnection,
  deps: Pick<SyncContext, "fetchImpl" | "lanFetch" | "now" | "signal">,
  healthWhy: string | null = null,
): Promise<{ lan: LanLink | null; why: string }> {
  let ticket: { ticket?: string; expires_iso?: string; lan?: Array<{ host?: string; port?: number }>; cert_sha256?: string };
  try {
    const url = upstreamRunnerUrl(["api", "sync", "ticket"], "", connection);
    const response = await deps.fetchImpl(url, {
      method: "POST",
      headers: runnerHeaders(connection),
      cache: "no-store",
      signal: deps.signal,
    });
    if (!response.ok) return { lan: null, why: `runner offers no LAN sync (${response.status})` };
    ticket = await response.json();
  } catch {
    return { lan: null, why: "could not get a LAN ticket from the runner" };
  }
  const certSha = typeof ticket.cert_sha256 === "string" ? ticket.cert_sha256 : "";
  const addresses = (Array.isArray(ticket.lan) ? ticket.lan : []).filter(
    (a): a is { host: string; port: number } => typeof a?.host === "string" && Number.isInteger(a?.port),
  );
  if (!ticket.ticket || !certSha || !addresses.length) return { lan: null, why: "runner reported no LAN address" };
  const expiresMs = Date.parse(String(ticket.expires_iso));
  let mismatch = false;
  for (const address of addresses) {
    const target: LanTarget = { host: address.host, port: address.port, certSha256: certSha };
    try {
      const probe = await deps.lanFetch(target, "/api/health", {
        headers: { [TICKET_HEADER]: ticket.ticket },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      await probe.body?.cancel().catch(() => {});
      if (probe.ok) {
        return { lan: { target, ticket: ticket.ticket, expiresMs: Number.isFinite(expiresMs) ? expiresMs : deps.now() + 10 * 60_000 }, why: "" };
      }
    } catch (error) {
      if (error instanceof PinMismatchError) mismatch = true;
    }
  }
  return {
    lan: null,
    why: mismatch
      ? "LAN certificate does not match the hub's pin"
      : healthWhy
        ? `LAN unreachable: ${healthWhy}`
        : "LAN unreachable from this PC",
  };
}

export class RunnerSyncer {
  private lan: LanState | null = null;
  private lanCheckedAt = 0;
  private lanStale = true;
  private lanWhy = "LAN not probed yet";
  private streamUpload: boolean | null = null;
  private streamUploadAt = 0;
  private failUntil = new Map<string, number>();
  private healthWhy: string | null = null;
  private readonly fsOps: FsOps;

  private state: RunnerSyncStatus;

  constructor(private readonly runner: SyncRunner, private readonly ctx: SyncContext) {
    this.fsOps = ctx.fsOps ?? fs_ops();
    this.state = {
      id: runner.id,
      name: runner.name,
      via: null,
      why: "",
      queue: 0,
      current: null,
      last_error: null,
      conflicts: 0,
      synced: 0,
    };
  }

  status(): RunnerSyncStatus {
    return { ...this.state, current: this.state.current ? { ...this.state.current } : null };
  }

  /** Forget per-run backoffs so SYNC NOW retries everything immediately. */
  clearBackoff(): void {
    this.failUntil.clear();
    this.lanStale = true;
  }

  // --- hub-side calls ---------------------------------------------------------------------

  private hubGet(parts: string[], signal?: AbortSignal): Promise<Response> {
    const url = upstreamRunnerUrl(parts, "", this.runner.connection);
    return this.ctx.fetchImpl(url, { headers: runnerHeaders(this.runner.connection), cache: "no-store", signal: signal ?? this.ctx.signal });
  }

  private async listRuns(): Promise<RemoteRun[]> {
    const response = await this.hubGet(["api", "runs"]);
    if (!response.ok) throw new Error(`runner returned ${response.status} listing runs`);
    const body = (await response.json()) as unknown;
    if (!Array.isArray(body)) return [];
    return body.filter((e): e is RemoteRun => typeof (e as RemoteRun)?.run_id === "string");
  }

  /** `lan.firewall/profile` from /api/health, so the UI can say why sync is not using the LAN. */
  private async refreshHealth(): Promise<void> {
    try {
      const response = await this.hubGet(["api", "health"]);
      if (!response.ok) return;
      const body = (await response.json()) as { lan?: { firewall?: string; profile?: string } };
      const lan = body?.lan;
      if (!lan) {
        this.healthWhy = null;
        return;
      }
      if (lan.firewall === "missing") this.healthWhy = `firewall rule missing (network profile ${lan.profile ?? "unknown"})`;
      else if (lan.profile === "Public") this.healthWhy = "runner network profile is Public";
      else this.healthWhy = null;
    } catch {
      // health is advisory
    }
  }

  /** Whether the hub can stream bulk bytes. A direct (non-hub) console has no relay, so bulk is fine. */
  private async hubStreams(): Promise<boolean> {
    const hub = hubRunnersUrl(this.runner.connection);
    if (!hub) return true;
    if (this.streamUpload !== null && this.ctx.now() - this.streamUploadAt < HUB_INFO_TTL_MS) return this.streamUpload;
    let streams = false;
    try {
      const response = await this.ctx.fetchImpl(hub.url, { headers: runnerHeaders(this.runner.connection), cache: "no-store", signal: this.ctx.signal });
      if (response.ok) {
        const body = (await response.json()) as Array<{ id?: string; stream_upload?: unknown }>;
        const mine = Array.isArray(body) ? body.find((r) => r?.id === hub.runnerId) : undefined;
        streams = mine?.stream_upload === true; // a missing field means a v1 hub
      }
    } catch {
      streams = false;
    }
    this.streamUpload = streams;
    this.streamUploadAt = this.ctx.now();
    return streams;
  }

  // --- LAN ----------------------------------------------------------------------------------

  private async ensureLan(force = false): Promise<void> {
    const fresh = this.ctx.now() - this.lanCheckedAt < LAN_REPROBE_MS;
    const ticketLive = !this.lan || this.lan.expiresMs - this.ctx.now() > 60_000;
    if (!force && !this.lanStale && fresh && ticketLive) return;
    this.lanStale = false;
    this.lanCheckedAt = this.ctx.now();
    this.lan = null;
    const { lan, why } = await probeLan(this.runner.connection, this.ctx, this.healthWhy);
    this.lan = lan;
    this.lanWhy = why;
  }

  private lanFailed(error: unknown): void {
    this.lan = null;
    this.lanStale = true; // re-probe after a LAN error
    this.lanWhy = error instanceof PinMismatchError ? "LAN certificate does not match the hub's pin" : "LAN connection failed";
  }

  /** Bulk bytes for one file: LAN when up, else the hub only if it streams. */
  private async fetchBytes(runId: string, rel: string): Promise<{ response: Response; via: "lan" | "hub" }> {
    const filePath = `/runs/${enc(runId)}/${rel.split("/").map(enc).join("/")}`;
    if (this.lan) {
      for (let attempt = 0; attempt < 2 && this.lan; attempt += 1) {
        try {
          const response = await this.ctx.lanFetch(this.lan.target, filePath, {
            headers: { [TICKET_HEADER]: this.lan.ticket },
            signal: this.ctx.signal,
          });
          if (response.status === 401 && attempt === 0) {
            await response.body?.cancel().catch(() => {});
            await this.ensureLan(true); // 401 on LAN -> re-ticket once
            continue;
          }
          if (response.ok || response.status === 404) return { response, via: "lan" };
          await response.body?.cancel().catch(() => {});
          this.lanFailed(new Error(`LAN returned ${response.status}`));
        } catch (error) {
          this.lanFailed(error);
        }
      }
    }
    if (!(await this.hubStreams())) throw new DeferredError("waiting: LAN unreachable, hub too old for bulk");
    const response = await this.hubGet(["runs", runId, ...rel.split("/")]);
    return { response, via: "hub" };
  }

  // --- one cycle ----------------------------------------------------------------------------

  async cycle(): Promise<void> {
    const { runsDir } = this.ctx;
    let entries: RemoteRun[];
    try {
      entries = await this.listRuns();
    } catch (error) {
      this.state.last_error = error instanceof Error ? error.message : "runner unreachable";
      this.state.queue = 0;
      return;
    }
    await this.refreshHealth();

    const work: RemoteRun[] = [];
    let conflicts = 0;
    for (const entry of entries) {
      const decision = decideRun(runsDir, this.runner.id, entry);
      if (decision === "download") work.push(entry);
      else if (decision === "conflict") conflicts += 1;
    }
    this.state.conflicts = conflicts;
    this.state.queue = work.length;
    if (!work.length) {
      this.state.last_error = null;
      // Nothing to move: surface the runner's own LAN diagnosis (firewall/profile) when it has one.
      if (!this.lan && this.healthWhy) this.state.why = this.healthWhy;
      return;
    }

    await this.ensureLan();
    this.state.why = this.lan ? "" : this.lanWhy;
    if (!this.lan && !(await this.hubStreams())) {
      this.state.via = null;
      this.state.why = `waiting: ${this.lanWhy || "LAN unreachable"}, hub too old for bulk`;
      return;
    }

    let remaining = work.length;
    for (const entry of work) {
      if (this.ctx.signal?.aborted) return;
      const id = entry.run_id;
      if ((this.failUntil.get(id) ?? 0) > this.ctx.now()) {
        remaining -= 1;
        this.state.queue = remaining;
        continue;
      }
      const holder = this.ctx.claims.get(id);
      if (holder && holder !== this.runner.id) {
        remaining -= 1;
        this.state.queue = remaining;
        continue;
      }
      this.ctx.claims.set(id, this.runner.id);
      try {
        // Another runner may have installed it while we waited our turn.
        if (decideRun(runsDir, this.runner.id, entry) !== "download") continue;
        await this.syncOne(entry);
        this.state.synced += 1;
        this.state.last_error = null;
        this.failUntil.delete(id);
      } catch (error) {
        if (error instanceof EngineLostError) throw error;
        if (error instanceof LocalChangedError) {
          this.state.conflicts += 1;
          this.state.why = error.message;
          continue;
        }
        if (error instanceof DeferredError) {
          this.state.why = error.message;
        } else {
          this.state.last_error = `${id}: ${error instanceof Error ? error.message : "sync failed"}`;
          this.failUntil.set(id, this.ctx.now() + RUN_FAIL_BACKOFF_MS);
        }
      } finally {
        this.ctx.claims.delete(id);
        this.state.current = null;
        remaining -= 1;
        this.state.queue = Math.max(0, remaining);
      }
    }
  }

  // --- one run ------------------------------------------------------------------------------

  private async syncOne(entry: RemoteRun): Promise<void> {
    const { runsDir } = this.ctx;
    const runId = safeRunId(entry.run_id);
    if (!runId) throw new Error("unsafe run id");
    const maxBytes = this.ctx.maxRunBytes ?? DEFAULT_MAX_RUN_BYTES;
    const maxFiles = this.ctx.maxRunFiles ?? DEFAULT_MAX_RUN_FILES;

    // Manifest always goes through the hub (small); bulk bytes pick their own transport.
    const manifestResponse = await this.hubGet(["api", "runs", runId, "files"]);
    if (!manifestResponse.ok) throw new Error(`manifest request failed (${manifestResponse.status})`);
    const manifest = (await manifestResponse.json()) as RunManifest;
    // Frame PNGs are never pulled: a runner that still holds them must not refill a pruned local run.
    // Under splat/ only the contract files come down: model.ply and training datasets (hundreds of MB) stay on the runner.
    const files = (Array.isArray(manifest?.files) ? manifest.files : []).filter(
      (f) => !(typeof f?.path === "string" && (isFrameIntermediate(f.path) || !isSyncablePath(f.path))),
    );
    if (!files.length) throw new Error("manifest listed no files");
    if (files.length > maxFiles) throw new Error(`manifest lists too many files (${files.length} > ${maxFiles})`);
    const declared = files.reduce((sum, f) => sum + (typeof f?.bytes === "number" && f.bytes > 0 ? f.bytes : 0), 0);
    if (declared > maxBytes) throw new Error(`run too large: manifest declares ${declared} bytes > ${maxBytes}`);
    for (const file of files) {
      if (typeof file?.path !== "string" || !isSafeRelPath(file.path)) throw new Error(`unsafe file path: ${String(file?.path)}`);
    }
    if (!files.some((f) => f.path === "metrics.json")) throw new Error("run is not finished (no metrics.json in manifest)");

    await this.ensureLan();

    const staging = path.join(runsDir, PULL_STAGING_DIRNAME, runId);
    fs.mkdirSync(staging, { recursive: true });

    // Resume: keep a staged file only if re-hashing it matches the CURRENT manifest; drop the rest.
    const wanted = new Map(files.map((f) => [f.path, f]));
    const done = new Set<string>();
    let received = 0;
    for (const rel of walkFiles(staging)) {
      const abs = path.join(staging, ...rel.split("/"));
      const want = wanted.get(rel);
      if (!want || typeof want.sha256 !== "string") {
        fs.rmSync(abs, { force: true });
        continue;
      }
      const size = fs.statSync(abs).size;
      if (size === want.bytes && (await hashFile(abs)) === want.sha256.toLowerCase()) {
        done.add(rel);
        received += size;
      } else {
        fs.rmSync(abs, { force: true });
      }
    }

    // Incremental: a local file whose size and sha match the manifest is not downloaded again. A re-sync
    // of a run that only gained a few files (splat/, a GLB) then moves just those. A seeded run merges
    // instead of swapping (see SyncRecord.seeded): its seeded paths are never replaced from the runner.
    const runDir = path.join(runsDir, runId);
    const prior = readRecord(runsDir, runId);
    const protectedPaths = new Set(prior?.runner_id === this.runner.id ? (prior.seeded ?? []) : []);
    const merge = protectedPaths.size > 0 && isPresent(runsDir, runId);
    const reused = new Set<string>();
    if (isPresent(runsDir, runId)) {
      for (const file of files) {
        if (done.has(file.path) || typeof file.sha256 !== "string") continue;
        const local = path.join(runDir, ...file.path.split("/"));
        let size: number;
        try {
          const stat = fs.statSync(local);
          if (!stat.isFile()) continue;
          size = stat.size;
        } catch {
          continue;
        }
        const same = size === file.bytes && (await hashFile(local)) === file.sha256.toLowerCase();
        if (!same && !(merge && protectedPaths.has(file.path))) continue;
        reused.add(file.path);
        if (!same) continue; // merge keeps its own seeded copy; nothing to stage
        const dest = path.join(staging, ...file.path.split("/"));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.rmSync(dest, { force: true });
        try {
          fs.linkSync(local, dest);
        } catch {
          fs.copyFileSync(local, dest); // hard links need the same volume and a filesystem that has them
        }
        done.add(file.path);
        received += size;
      }
    }

    const current = { run_id: runId, bytes_done: received, bytes_total: declared };
    this.state.current = current;
    let via: "lan" | "hub" = this.lan ? "lan" : "hub";

    for (const file of files) {
      if (done.has(file.path) || reused.has(file.path)) continue;
      const dest = path.join(staging, ...file.path.split("/"));
      let got: { bytes: number; sha256: string } | null = null;
      for (let attempt = 0; attempt < 2 && !got; attempt += 1) {
        const { response, via: usedVia } = await this.fetchBytes(runId, file.path);
        via = usedVia;
        this.state.via = usedVia;
        if (!response.ok) throw new Error(`download failed for ${file.path} (${response.status})`);
        let streamed = 0;
        try {
          got = await streamToFile(response, dest, maxBytes - received, file.path, (n) => {
            streamed += n;
            current.bytes_done = received + streamed;
          });
        } catch (error) {
          current.bytes_done = received;
          const message = error instanceof Error ? error.message : "";
          if (usedVia === "lan" && !message.startsWith("run too large") && attempt === 0) {
            this.lanFailed(error); // mid-run LAN failure: continue via the hub, else the run defers
            continue;
          }
          throw error;
        }
      }
      if (!got) throw new Error(`download failed for ${file.path}`);
      if (typeof file.sha256 !== "string" || got.sha256 !== file.sha256.toLowerCase()) {
        fs.rmSync(dest, { force: true });
        throw new Error(`sha256 mismatch for ${file.path}`);
      }
      received += got.bytes;
      current.bytes_done = received;
    }

    const rels = files.map((f) => f.path);
    if (merge) {
      await this.installMerge(runId, rels.filter((p) => !reused.has(p)), staging, entry, via, prior?.seeded ?? []);
    } else {
      await this.install(runId, rels, staging, entry, via);
    }
  }

  /**
   * Seeded runs: move only what was downloaded into the existing directory and leave everything else
   * (local renders, the seeded files) exactly as it is. metrics.json is never in `rels` here: it is a
   * seeded path, so it is protected.
   */
  private async installMerge(runId: string, rels: string[], staging: string, entry: RemoteRun, via: "lan" | "hub", seeded: string[]): Promise<void> {
    const { runsDir } = this.ctx;
    const runDir = path.join(runsDir, runId);
    if (!this.ctx.stillOwner()) throw new EngineLostError();
    for (const rel of rels) {
      const dest = path.join(runDir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.rmSync(dest, { force: true });
      fs.renameSync(path.join(staging, ...rel.split("/")), dest);
    }
    fs.rmSync(staging, { recursive: true, force: true });
    writeRecord(runsDir, runId, {
      runner_id: this.runner.id,
      remote_fingerprint: typeof entry.fingerprint === "string" ? entry.fingerprint : null,
      local_fingerprint: localFingerprint(runDir),
      synced_iso: new Date(this.ctx.now()).toISOString(),
      via,
      state: "settled",
      seeded,
    });
  }

  // --- install ------------------------------------------------------------------------------

  private async renameWithRetry(from: string, to: string): Promise<void> {
    const sleep = this.ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        this.fsOps.rename(from, to);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
        await sleep(100 * 2 ** attempt);
      }
    }
    throw lastError;
  }

  private async install(runId: string, rels: string[], staging: string, entry: RemoteRun, via: "lan" | "hub"): Promise<void> {
    const { runsDir } = this.ctx;
    const runDir = path.join(runsDir, runId);
    if (!this.ctx.stillOwner()) throw new EngineLostError();

    const record = (state: SyncRecord["state"], over: Partial<SyncRecord> = {}): SyncRecord => ({
      runner_id: this.runner.id,
      remote_fingerprint: typeof entry.fingerprint === "string" ? entry.fingerprint : null,
      local_fingerprint: "",
      synced_iso: new Date(this.ctx.now()).toISOString(),
      via,
      state,
      ...over,
    });

    if (isPresent(runsDir, runId)) {
      // Re-sync: swap the whole directory so files dropped on the runner vanish here too.
      const prior = readRecord(runsDir, runId);
      const priorRecord: SyncRecord = prior ?? record("settled");
      // decideRun checked "local unchanged" BEFORE the download; re-check right before replacing it.
      if (prior && prior.local_fingerprint && localFingerprint(runDir) !== prior.local_fingerprint) {
        fs.rmSync(staging, { recursive: true, force: true });
        throw new LocalChangedError(runId);
      }
      writeRecord(runsDir, runId, { ...priorRecord, state: "swapping" });
      const old = path.join(syncDir(runsDir), `old-${runId}`);
      fs.rmSync(old, { recursive: true, force: true });
      try {
        await this.renameWithRetry(runDir, old);
      } catch (error) {
        writeRecord(runsDir, runId, { ...priorRecord, state: "retry" });
        throw new Error(`could not replace ${runId} (files in use?): ${error instanceof Error ? error.message : "rename failed"}`);
      }
      try {
        this.fsOps.rename(staging, runDir);
      } catch (error) {
        try {
          this.fsOps.rename(old, runDir); // put the old copy back
        } catch {
          // recoverSwaps restores it on the next start
        }
        writeRecord(runsDir, runId, { ...priorRecord, state: "retry" });
        throw new Error(`could not install ${runId}: ${error instanceof Error ? error.message : "rename failed"}`);
      }
      fs.rmSync(old, { recursive: true, force: true });
    } else {
      // First sync (or resuming an interrupted one): move files in, metrics.json LAST, so a dir
      // without it still reads as unfinished.
      const ordered = [...rels.filter((p) => p !== "metrics.json"), ...rels.filter((p) => p === "metrics.json")];
      for (const rel of ordered) {
        const dest = path.join(runDir, ...rel.split("/"));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.rmSync(dest, { force: true });
        fs.renameSync(path.join(staging, ...rel.split("/")), dest);
      }
      fs.rmSync(staging, { recursive: true, force: true });
    }
    writeRecord(runsDir, runId, record("settled", { local_fingerprint: localFingerprint(runDir) }));
  }
}
