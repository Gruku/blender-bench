// User intent: the dev PC is the single source of truth for tasks/ + contestants.yaml, and every
// runner is brought in line before an Eval Lab launch. Content set + hash mirror
// apps/console/console/content.py exactly (both suites pin one shared vector).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zipSync, type Zippable } from "fflate";
import type { RunnerConnection } from "./runnerConnection";
import { PROXY_HEADERS_TIMEOUT_MS, upstreamRunnerUrl } from "./runnerProxy";
import type { ContentDiff } from "./contentSyncTypes";
import { RunnerUnreachableError, runnerHeaders } from "./runnerPull";

export const TASKS_DIR = "tasks";
export const CONTESTANTS_FILE = "harness/contestants.yaml";
const FETCHED_SEGMENT = "_fetched";

const byUtf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

export function isContentPath(rel: string): boolean {
  if (rel === CONTESTANTS_FILE) return true;
  const parts = rel.split("/");
  return parts.length >= 2
    && parts[0] === TASKS_DIR
    && !parts.includes(FETCHED_SEGMENT)
    && parts.every((p) => p !== "" && p !== "." && p !== "..");
}

/** Every content-set file under `repoRoot` as sorted POSIX relpaths. Symlinks are never followed or listed. */
export function contentFiles(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== FETCHED_SEGMENT) walk(path.join(dir, entry.name), childRel);
      } else if (entry.isFile() && isContentPath(childRel)) {
        out.push(childRel);
      }
    }
  };
  const tasks = path.join(repoRoot, TASKS_DIR);
  if (fs.existsSync(tasks) && fs.lstatSync(tasks).isDirectory()) walk(tasks, TASKS_DIR);
  const contestants = path.join(repoRoot, ...CONTESTANTS_FILE.split("/"));
  if (fs.existsSync(contestants) && fs.lstatSync(contestants).isFile()) out.push(CONTESTANTS_FILE);
  return out.sort(byUtf8);
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** The content hash from `{relpath: sha256 hex}`: sha256 of sorted `<rel>\t<sha>\n` lines. */
export function hashEntries(entries: Record<string, string>): string {
  const digest = createHash("sha256");
  for (const rel of Object.keys(entries).sort(byUtf8)) digest.update(`${rel}\t${entries[rel]}\n`, "utf8");
  return digest.digest("hex");
}

export type LocalContent = { hash: string; files: string[]; bytes: Map<string, Uint8Array>; entries: Record<string, string> };

/** Read the local content set once: its hash, file list, and bytes (for the zip). */
export function readLocalContent(repoRoot: string): LocalContent {
  const files = contentFiles(repoRoot);
  const bytes = new Map<string, Uint8Array>();
  const entries: Record<string, string> = {};
  for (const rel of files) {
    const data = fs.readFileSync(path.join(repoRoot, ...rel.split("/")));
    bytes.set(rel, data);
    entries[rel] = sha256(data);
  }
  return { hash: hashEntries(entries), files, bytes, entries };
}

/** A zip of the content set, file entries only (the console refuses anything else). */
export function buildContentZip(content: LocalContent): Uint8Array {
  const tree: Zippable = {};
  // Flat keys: fflate treats "a/b" keys as paths without emitting directory entries.
  for (const rel of content.files) tree[rel] = [content.bytes.get(rel)!, { level: 6 }];
  return zipSync(tree);
}

const DIFF_CAP = 20;

const WRITE_TIMEOUT_MS = 120_000;

/** Pure diff of two `{relpath: sha}` maps; sorted UTF-8, each list capped at 20. */
export function diffEntries(local: Record<string, string>, remote: Record<string, string>): ContentDiff {
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const rel of Object.keys(local)) {
    if (!(rel in remote)) added.push(rel);
    else if (remote[rel] !== local[rel]) changed.push(rel);
  }
  for (const rel of Object.keys(remote)) if (!(rel in local)) removed.push(rel);
  const total = added.length + changed.length + removed.length;
  const cap = (list: string[]) => list.sort(byUtf8).slice(0, DIFF_CAP);
  const truncated = added.length > DIFF_CAP || changed.length > DIFF_CAP || removed.length > DIFF_CAP;
  return { added: cap(added), changed: cap(changed), removed: cap(removed), total, truncated };
}

/** The runner's console answered 502 `console unreachable`: the agent is up but its console is down (e.g. mid-update). */
export class ConsoleDownError extends Error {
  origin: string;
  constructor(origin: string, message?: string) {
    super(message || `runner console is down at ${origin}`);
    this.name = "ConsoleDownError";
    this.origin = origin;
  }
}

export type RemoteContent = {
  hash: string;
  files: number | null;
  entries?: Record<string, string>;
  package_revision: string | null;
  package_dirty: boolean | null;
};

const isTimeout = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/** Classify a non-OK relay answer: unreachable, console down, or a plain Error. */
async function failFor(res: Response, origin: string, what: string): Promise<never> {
  let text = "";
  try { text = await res.text(); } catch { /* ignore */ }
  if (res.status === 502 && text.includes("console unreachable")) throw new ConsoleDownError(origin);
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    throw new RunnerUnreachableError(origin, `runner at ${origin} unreachable (${res.status}${text.includes("runner offline") ? " runner offline" : ""})`);
  }
  if (res.status === 404) throw new Error(`runner at ${origin} has no content sync (update the runner)`);
  throw new Error(`runner returned ${res.status} ${what}`);
}

/** Read a runner's content hash (and per-file entries when asked). same timeout as the proxy. */
export async function readRemoteContent(opts: {
  fetchImpl: typeof fetch;
  connection: RunnerConnection;
  withEntries?: boolean;
}): Promise<RemoteContent> {
  const { fetchImpl, connection, withEntries } = opts;
  const url = upstreamRunnerUrl(["api", "content"], withEntries ? "entries=1" : "", connection);
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: runnerHeaders(connection), cache: "no-store", signal: AbortSignal.timeout(PROXY_HEADERS_TIMEOUT_MS) });
  } catch (e) {
    throw new RunnerUnreachableError(url.origin, isTimeout(e) ? `runner at ${url.origin} timed out` : undefined);
  }
  if (!res.ok) await failFor(res, url.origin, "reading its content");
  const body = (await res.json()) as Record<string, unknown>;
  if (typeof body.hash !== "string") throw new Error("runner returned no content hash");
  const entries = body.entries && typeof body.entries === "object" && !Array.isArray(body.entries)
    ? (body.entries as Record<string, string>) : undefined;
  return {
    hash: body.hash,
    files: typeof body.files === "number" ? body.files : null,
    ...(entries ? { entries } : {}),
    package_revision: typeof body.package_revision === "string" ? body.package_revision : null,
    package_dirty: typeof body.package_dirty === "boolean" ? body.package_dirty : null,
  };
}

export type ContentSyncResult = {
  synced: boolean;
  hash: string;
  files: number;
  runner: string;
  written?: string[];
  deleted?: string[];
  diff?: ContentDiff | null;
};

/**
 * Bring `connection`'s content set in line with `repoRoot`'s. Equal hashes → no
 * upload (the local console shares this repo, so it is always a no-op there).
 * Throws RunnerUnreachableError when the runner can't be reached at all, Error
 * for a refused/failed upload or a hash that still differs afterwards.
 */
export async function syncRunnerContent(opts: {
  fetchImpl: typeof fetch;
  connection: RunnerConnection;
  repoRoot: string;
  local?: LocalContent;
  /** Called with what the runner reported before any upload (hash, entries, package revision). */
  onRemote?: (remote: RemoteContent) => void;
}): Promise<ContentSyncResult> {
  const { fetchImpl, connection, repoRoot } = opts;
  const url = upstreamRunnerUrl(["api", "content"], "", connection);
  const headers = runnerHeaders(connection);
  const local = opts.local ?? readLocalContent(repoRoot);

  const before = await readRemoteContent({ fetchImpl, connection, withEntries: true });
  opts.onRemote?.(before);
  if (before.hash === local.hash) {
    return { synced: false, hash: local.hash, files: local.files.length, runner: url.origin, diff: null };
  }
  const diff = before.entries ? diffEntries(local.entries, before.entries) : null;

  let put: Response;
  try {
    put = await fetchImpl(url, {
      method: "PUT",
      headers: { ...(headers as Record<string, string> | undefined), "content-type": "application/zip" },
      body: buildContentZip(local) as BodyInit,
      cache: "no-store",
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (e) {
    throw new RunnerUnreachableError(url.origin, isTimeout(e) ? `runner at ${url.origin} timed out during upload` : undefined);
  }
  let body: { hash?: unknown; error?: unknown; written?: unknown; deleted?: unknown } = {};
  try { body = await put.json(); } catch { /* non-JSON error page */ }
  if (!put.ok) {
    if (put.status === 503 || put.status === 504) throw new RunnerUnreachableError(url.origin);
    throw new Error(`content upload refused (${put.status})${typeof body.error === "string" ? `: ${body.error}` : ""}`);
  }
  if (body.hash !== local.hash) {
    throw new Error("content hash still differs after upload — runner and dev PC disagree on the content set");
  }
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    synced: true, hash: local.hash, files: local.files.length, runner: url.origin,
    written: strs(body.written), deleted: strs(body.deleted), diff,
  };
}
