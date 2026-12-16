// User intent: the shared, testable primitives for bringing a runner's runs into the local runs/ tree
// (id/path guards, bounded hashed streaming, B-001 limits). The sync engine (runSync.ts) is the only
// caller that actually pulls; nothing here owns scheduling.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RunnerConnection } from "./runnerConnection";

/**
 * Bounds on what one run may pull (B-001). The manifest is untrusted input —
 * the path and hash of every file are already treated as adversarial, and its
 * SIZE must be too, or a hostile (or merely huge) run OOMs this process by
 * being buffered in full before any write. Defaults are far above a real run
 * (~14 MB / ~12 files observed) so they never block legitimate work.
 */
export const DEFAULT_MAX_RUN_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MAX_RUN_FILES = 2000;

export type ManifestFile = { path: string; bytes: number; sha256: string };
export type RunManifest = { run_id: string; files: ManifestFile[]; total_bytes: number };

// Thrown only when the runner itself can't be reached (or won't list runs) —
// the route maps this to a 502, matching the proxy's offline shape. Per-run
// failures never surface as this.
export class RunnerUnreachableError extends Error {
  origin: string;
  constructor(origin: string, message?: string) {
    super(message || `runner service unavailable at ${origin}`);
    this.name = "RunnerUnreachableError";
    this.origin = origin;
  }
}

// One repo-root resolution for every dev route; re-exported for existing importers.
export { defaultRepoRoot } from "./repoRoot";

/**
 * A run_id must be a single, benign path segment with the real run-id shape (it contains `__`,
 * never starts with `.` or `_`), so `.sync`, `.pulling`, `_archive` or junk from a runner can
 * never be written into runs/.
 */
export function safeRunId(id: string): string | null {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0")) return null;
  if (id.startsWith(".") || id.startsWith("_")) return null;
  if (!id.includes("__")) return null;
  if (/^[a-zA-Z]:/.test(id)) return null;
  return id;
}

/** A manifest path must be POSIX-relative and stay inside the run dir. */
export function isSafeRelPath(p: string): boolean {
  if (!p || p.includes("\\")) return false;
  if (p.startsWith("/")) return false;
  if (/^[a-zA-Z]:/.test(p)) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

export function runnerHeaders(connection: RunnerConnection): HeadersInit | undefined {
  return connection.token ? { "x-blender-bench-token": connection.token } : undefined;
}

/**
 * Stream a response body to `dest`, hashing as it goes, never holding more than
 * one chunk in memory and never writing past `budget` bytes (B-001).
 *
 * Buffering a whole run first meant a transcript of hundreds of MB sat in the
 * dev server's heap and was hashed in one blocking call, stalling every other
 * Eval Lab request until runner listings timed out. Streaming keeps the event
 * loop free between chunks. content-length is trusted only to reject early.
 */
export async function streamToFile(
  response: Response,
  dest: string,
  budget: number,
  label: string,
  onBytes?: (n: number) => void,
): Promise<{ bytes: number; sha256: string }> {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > budget) {
    throw new Error(`run too large: ${label} declares ${declared} bytes, budget ${budget}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const hash = createHash("sha256");
  const body = response.body as ReadableStream<Uint8Array> | null | undefined;
  if (!body?.getReader) {
    // No stream to bound (older/stubbed responses) — fall back, then check.
    const data = Buffer.from(await response.arrayBuffer());
    if (data.byteLength > budget) throw new Error(`run too large: ${label} exceeds ${budget} bytes`);
    fs.writeFileSync(dest, data);
    onBytes?.(data.byteLength);
    return { bytes: data.byteLength, sha256: hash.update(data).digest("hex") };
  }
  const out = fs.createWriteStream(dest);
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > budget) throw new Error(`run too large: ${label} exceeds ${budget} bytes`);
      hash.update(value);
      onBytes?.(value.byteLength);
      if (!out.write(value)) await new Promise<void>((resolve) => out.once("drain", () => resolve()));
    }
  } finally {
    // Stop the sender rather than draining what we already refused.
    await reader.cancel().catch(() => {});
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  }
  return { bytes: total, sha256: hash.digest("hex") };
}

/** Where a run is assembled before it is moved into runs/<id>; never listed (no metrics.json at its root). */
export const PULL_STAGING_DIRNAME = ".pulling";

/** sha256 of an existing file, streamed so a 170 MB transcript never sits in memory. */
export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
