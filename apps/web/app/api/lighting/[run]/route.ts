import path from "node:path";
import { resolveRunDir } from "@/lib/runsData";
import { serveRedactedJson } from "@/lib/serveArtifact";

export const dynamic = "force-dynamic";

/**
 * Serves a run's `lighting.json` from `<BENCH_RUNS_DIR>/<run>/lighting.json`.
 * The harness writes this sidecar at capture time (the full authored lighting
 * rig — area lights, world/HDRI, emissives — that glTF drops) so the viewer's
 * SCENE-LIGHTS mode can relight the scene honestly. `run` must be a well-formed,
 * existing run id (same traversal discipline as the scene route); the file name
 * is fixed so there is no user path segment. 404 when a run has no sidecar.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ run: string }> }) {
  const { run } = await params;
  const runDir = resolveRunDir(run);
  if (!runDir) return new Response("Not found", { status: 404 });

  // Light and world names are model-authored text: same public redaction as every other run text.
  return serveRedactedJson(path.join(runDir, "lighting.json"), "no-store");
}
