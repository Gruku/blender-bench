// User intent: serve a run's hero camera (renders/camera.json) so the 3D viewer can open at the hero framing.
import path from "node:path";
import { resolveRunDir } from "@/lib/runsData";
import { serveRedactedJson } from "@/lib/serveArtifact";

export const dynamic = "force-dynamic";

/** Fixed filename, no user path segment; 404 when the run has no sidecar. */
export async function GET(_req: Request, { params }: { params: Promise<{ run: string }> }) {
  const { run } = await params;
  const runDir = resolveRunDir(run);
  if (!runDir) return new Response("Not found", { status: 404 });
  return serveRedactedJson(path.join(runDir, "renders", "camera.json"), "private, max-age=60, must-revalidate");
}
