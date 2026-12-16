// User intent: serve a run's deduplicated viewport screenshots (the sidecar files
// that transcript tool_result events reference by image_ref) to the transcript
// inspector, over the same safe per-run file path the renders route uses.
import fs from "node:fs";
import path from "node:path";
import { resolveRunDir } from "@/lib/runsData";

export const dynamic = "force-dynamic";

const NAME_RE = /^[\w.-]+$/;
const EXT_RE = /\.(png|jpe?g|webp)$/i;
const CONTENT_TYPE: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/**
 * Serves a transcript screenshot from `<BENCH_RUNS_DIR>/<run>/screenshots/<file>`.
 * `run` must be a well-formed, existing run id; `file` is restricted to a safe
 * basename with an image extension so path traversal cannot escape the dir.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ run: string; file: string }> },
) {
  const { run, file } = await params;

  const runDir = resolveRunDir(run);
  if (!runDir) return new Response("Not found", { status: 404 });
  if (!NAME_RE.test(file) || !EXT_RE.test(file) || file !== path.basename(file)) {
    return new Response("Not found", { status: 404 });
  }

  const shotsDir = path.join(runDir, "screenshots");
  const filePath = path.join(shotsDir, file);
  // Defense-in-depth: the resolved path must stay inside the screenshots dir.
  if (path.relative(shotsDir, filePath).includes("..")) {
    return new Response("Not found", { status: 404 });
  }

  let data: Buffer;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return new Response("Not found", { status: 404 });
    data = fs.readFileSync(filePath);
  } catch {
    return new Response("Not found", { status: 404 });
  }

  const type = CONTENT_TYPE[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  return new Response(new Uint8Array(data), {
    status: 200,
    headers: { "Content-Type": type, "Cache-Control": "no-store" },
  });
}
