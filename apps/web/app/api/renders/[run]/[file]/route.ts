import path from "node:path";
import { resolveRunDir } from "@/lib/runsData";
import { serveRender } from "@/lib/serveArtifact";
import { attachmentDisposition, renderDownloadName } from "@/lib/runDownloads";

export const dynamic = "force-dynamic";

/**
 * Serves a render/media file from `<BENCH_RUNS_DIR>/<run>/renders/<file>`.
 * `run` must be a well-formed, existing run id; the filename whitelist,
 * traversal guard, and HTTP Range handling all live in serveArtifact so this
 * route and the blind-vote route stay byte-for-byte identical.
 * `?download=1` turns a successful response into an attachment named <task>__<model>__rN__<file>
 * (the DOWNLOAD VIDEO / ORBIT buttons). The blind-vote route has no such flag: names would unblind a run.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ run: string; file: string }> },
) {
  const { run, file } = await params;

  // resolveRunDir validates the id and finds the run in the active pool or the
  // archive; archived runs serve their renders exactly like active ones.
  const runDir = resolveRunDir(run);
  if (!runDir) return new Response("Not found", { status: 404 });

  const response = await serveRender(path.join(runDir, "renders"), file, req);
  if (new URL(req.url).searchParams.get("download") !== "1" || (response.status !== 200 && response.status !== 206)) return response;
  const headers = new Headers(response.headers);
  headers.set("Content-Disposition", attachmentDisposition(renderDownloadName(run, file)));
  return new Response(response.body, { status: response.status, headers });
}
