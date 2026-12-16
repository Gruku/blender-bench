// User intent: get a run that only exists on this PC onto a runner so a post-process job (splat) can run
// there — uploading ONLY the files the job needs, over the LAN, resumable per file, and recording that
// the runner is now the run's home so later outputs sync back without ever pulling the run wholesale.
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { hashFile, isSafeRelPath, runnerHeaders, safeRunId } from "./runnerPull";
import { upstreamRunnerUrl } from "./runnerProxy";
import { isPresent, localFingerprint, probeLan, readRecord, TICKET_HEADER, writeRecord, type SyncContext, type SyncRunner } from "./runSync";
import { SPLAT_JOB_INPUTS, SPLAT_JOB_OPTIONAL_INPUTS } from "./splatContract";
import type { LanTarget } from "./syncTransport";

/** Refresh a seed ticket this long before it expires. */
const TICKET_REFRESH_MS = 60_000;
/** Assumed lifetime when an older runner returns no ttl_s: shorter than any real seed ticket. */
const DEFAULT_TICKET_TTL_S = 5 * 60;
/** A runner finishing a large file (flush + hash) is silent for a moment; tolerate more than the 30 s download idle. */
const UPLOAD_IDLE_MS = 120_000;
const enc = encodeURIComponent;

export type SeedDeps = Pick<SyncContext, "runsDir" | "fetchImpl" | "lanFetch" | "now" | "signal">;

export type SeedProgress = {
  run_id: string;
  phase: "checking" | "uploading" | "recording";
  file?: string;
  bytes_done: number;
  bytes_total: number;
};

export type SeedResult = {
  run_id: string;
  /** "already-there": the runner already holds identical files; nothing was sent. */
  status: "seeded" | "already-there";
  uploaded: string[];
  skipped: string[];
  bytes_sent: number;
};

/** A precondition failed (no LAN, run missing locally, home elsewhere, ...): retrying the same call will not help. */
export class SeedRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedRefusedError";
  }
}

type RemoteFile = { path: string; bytes: number; sha256: string };

/** Files to send, metrics.json always last (it is what makes the run finished on the runner). */
export function seedOrder(files: readonly string[]): string[] {
  const rest = files.filter((f) => f !== "metrics.json");
  return [...rest, "metrics.json"];
}

async function errorText(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body?.error === "string") return body.error;
  } catch {
    // not JSON
  }
  return `HTTP ${response.status}`;
}

/**
 * A short-lived, write-scoped ticket for seeding ONE run, issued by the runner through the hub (the
 * runner's own token never leaves it; this PC only holds hub credentials). Honoured only by the runner's
 * LAN TLS listener, only for that run's seeding files.
 */
async function requestSeedTicket(runner: SyncRunner, runId: string, deps: SeedDeps): Promise<{ value: string; expiresMs: number }> {
  const response = await deps.fetchImpl(upstreamRunnerUrl(["api", "sync", "ticket"], "", runner.connection), {
    method: "POST",
    headers: { ...(runnerHeaders(runner.connection) as Record<string, string> | undefined), "content-type": "application/json" },
    body: JSON.stringify({ scope: "seed", run_id: runId }),
    cache: "no-store",
    signal: deps.signal,
  });
  if (!response.ok) {
    throw new SeedRefusedError(`runner would not issue a seed ticket (${response.status}: ${await errorText(response)}); is its package up to date?`);
  }
  const received = deps.now();
  const body = (await response.json()) as { ticket?: unknown; ttl_s?: unknown };
  if (typeof body.ticket !== "string" || !body.ticket) throw new SeedRefusedError("runner answered without a seed ticket");
  // Expiry counts from when WE received it, using the runner's ttl: never the runner's wall clock, which may differ from this PC's.
  const ttl = typeof body.ttl_s === "number" && body.ttl_s > 0 ? body.ttl_s : DEFAULT_TICKET_TTL_S;
  return { value: body.ticket, expiresMs: received + ttl * 1000 };
}

/**
 * Upload `files` of runs/<runId> to the runner over its pinned LAN listener (hub request bodies are
 * buffered inline, so a hub-only runner is refused rather than tried). Idempotent: files the runner
 * already holds with the same size and sha256 are skipped, so a rerun resumes after the last whole file.
 * On success a settled sync record names the runner as home and lists the seeded paths.
 */
export async function seedRun(
  runner: SyncRunner,
  runIdRaw: string,
  deps: SeedDeps,
  onProgress?: (p: SeedProgress) => void,
  files: readonly string[] = SPLAT_JOB_INPUTS,
  optional: readonly string[] = SPLAT_JOB_OPTIONAL_INPUTS,
): Promise<SeedResult> {
  const runId = safeRunId(runIdRaw);
  if (!runId) throw new SeedRefusedError(`unsafe run id: ${runIdRaw}`);
  const { runsDir } = deps;
  const runDir = path.join(runsDir, runId);
  const present = (rel: string) => fs.existsSync(path.join(runDir, ...rel.split("/")));
  const order = seedOrder([...files, ...optional.filter((rel) => !files.includes(rel) && present(rel))]);
  for (const rel of order) {
    if (!isSafeRelPath(rel)) throw new SeedRefusedError(`unsafe seed path: ${rel}`);
    if (!fs.existsSync(path.join(runDir, ...rel.split("/")))) throw new SeedRefusedError(`${runId} has no ${rel} locally; nothing to seed`);
  }
  if (!isPresent(runsDir, runId)) throw new SeedRefusedError(`${runId} is not a finished run locally`);
  const prior = readRecord(runsDir, runId);
  if (prior && prior.runner_id !== runner.id) {
    throw new SeedRefusedError(`${runId} already belongs to runner ${prior.runner_id}; seeding it to ${runner.id} would orphan its outputs`);
  }
  const { lan, why } = await probeLan(runner.connection, deps);
  if (!lan) throw new SeedRefusedError(`seed needs LAN: ${why}`);
  const target: LanTarget = lan.target;
  let ticket: { value: string; expiresMs: number } | null = null;
  const authHeaders = async () => {
    if (!ticket || ticket.expiresMs - deps.now() < TICKET_REFRESH_MS) ticket = await requestSeedTicket(runner, runId, deps);
    return { [TICKET_HEADER]: ticket.value };
  };

  // Local sizes and hashes, streamed (scene.blend can be hundreds of MB).
  const local = new Map<string, { abs: string; bytes: number; sha256: string }>();
  let total = 0;
  for (const rel of order) {
    const abs = path.join(runDir, ...rel.split("/"));
    local.set(rel, { abs, bytes: fs.statSync(abs).size, sha256: await hashFile(abs) });
    total += local.get(rel)!.bytes;
  }
  const progress = (phase: SeedProgress["phase"], done: number, file?: string) =>
    onProgress?.({ run_id: runId, phase, file, bytes_done: done, bytes_total: total });
  progress("checking", 0);

  const query = order.map((rel) => `path=${enc(rel)}`).join("&");
  let stateResponse = await deps.lanFetch(target, `/api/runs/${enc(runId)}/seed-state?${query}`, { headers: await authHeaders(), signal: deps.signal });
  if (stateResponse.status === 401) {
    // The runner no longer honours the ticket (expired, or its clock/ttl differ): one fresh ticket, one retry.
    await stateResponse.body?.cancel().catch(() => {});
    ticket = null;
    stateResponse = await deps.lanFetch(target, `/api/runs/${enc(runId)}/seed-state?${query}`, { headers: await authHeaders(), signal: deps.signal });
  }
  if (!stateResponse.ok) throw new Error(`seed-state failed (${stateResponse.status}): ${await errorText(stateResponse)}`);
  const state = (await stateResponse.json()) as { finished?: boolean; files?: RemoteFile[] };
  const remote = new Map((Array.isArray(state.files) ? state.files : []).map((f) => [f.path, f]));
  const same = (rel: string) => {
    const have = remote.get(rel);
    const want = local.get(rel)!;
    return have !== undefined && have.bytes === want.bytes && have.sha256 === want.sha256;
  };
  // A run already finished on the runner only has to hold the required inputs; the optional capture_result.json
  // may differ or be missing there without refusing anything (a finished run cannot gain files, so it is not sent).
  if (state.finished && !seedOrder(files).every(same)) {
    throw new SeedRefusedError(`the runner already holds a different finished copy of ${runId}; refusing to overwrite it`);
  }

  const uploaded: string[] = [];
  const skipped: string[] = [];
  let done = 0;
  let sent = 0;
  for (const rel of order) {
    const item = local.get(rel)!;
    if (state.finished && !same(rel)) continue; // optional file on a finished runner copy: leave it
    if (same(rel)) {
      skipped.push(rel);
      done += item.bytes;
      progress("uploading", done, rel);
      continue;
    }
    let failure: unknown;
    let refreshed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Progress is counted by a stage in the pipe, never by a "data" listener: that starts the file flowing at once,
      // and everything read while the LAN connection is still being opened is lost (the runner got 0 bytes).
      const source = fs.createReadStream(item.abs);
      let streamed = 0;
      const stream = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          streamed += chunk.length;
          progress("uploading", done + streamed, rel);
          callback(null, chunk);
        },
      });
      source.once("error", (error) => stream.destroy(error));
      source.pipe(stream);
      try {
        const response = await deps.lanFetch(target, `/api/runs/${enc(runId)}/files/${rel.split("/").map(enc).join("/")}`, {
          method: "PUT",
          headers: {
            ...(await authHeaders()),
            "x-content-sha256": item.sha256,
            "content-length": String(item.bytes),
            "content-type": "application/octet-stream",
          },
          body: stream as unknown as Readable,
          signal: deps.signal,
          idleMs: UPLOAD_IDLE_MS,
        });
        if (response.ok) {
          await response.body?.cancel().catch(() => {});
          failure = undefined;
          break;
        }
        if (response.status === 401 && !refreshed) {
          refreshed = true;
          ticket = null; // expired or not honoured: fetch a fresh ticket and send the file again
          failure = new Error(`upload of ${rel} was refused (401)`);
          continue;
        }
        const message = await errorText(response);
        // 4xx other than a corrupted transfer (422) is a verdict, not a flake: do not resend 300 MB into it.
        if (response.status >= 400 && response.status < 500 && response.status !== 422) {
          throw new SeedRefusedError(`runner refused ${rel} (${response.status}): ${message}`);
        }
        failure = new Error(`upload of ${rel} failed (${response.status}): ${message}`);
      } catch (error) {
        if (error instanceof SeedRefusedError) throw error;
        failure = error;
      } finally {
        source.destroy();
        stream.destroy();
      }
    }
    if (failure) throw failure instanceof Error ? failure : new Error(`upload of ${rel} failed`);
    uploaded.push(rel);
    done += item.bytes;
    sent += item.bytes;
    progress("uploading", done, rel);
  }

  // The runner's own fingerprint of the run as it is now: the baseline later outputs are compared with.
  progress("recording", done);
  let remoteFingerprint: string | null = null;
  try {
    const listing = await deps.fetchImpl(upstreamRunnerUrl(["api", "runs"], "", runner.connection), {
      headers: runnerHeaders(runner.connection),
      cache: "no-store",
      signal: deps.signal,
    });
    if (listing.ok) {
      const entries = (await listing.json()) as Array<{ run_id?: string; fingerprint?: unknown }>;
      const mine = Array.isArray(entries) ? entries.find((e) => e?.run_id === runId) : undefined;
      if (typeof mine?.fingerprint === "string") remoteFingerprint = mine.fingerprint;
    }
  } catch {
    // null baseline: the first sync cycle sees "changed" and merges nothing new, which is harmless
  }
  // A run synced FROM this runner earlier already has its record (and the runner has all of it): keep it.
  if (!prior) {
    writeRecord(runsDir, runId, {
      runner_id: runner.id,
      remote_fingerprint: remoteFingerprint,
      local_fingerprint: localFingerprint(runDir),
      synced_iso: new Date(deps.now()).toISOString(),
      via: "lan",
      state: "settled",
      seeded: order.filter((rel) => uploaded.includes(rel) || same(rel)),
    });
  }
  return { run_id: runId, status: uploaded.length ? "seeded" : "already-there", uploaded, skipped, bytes_sent: sent };
}
