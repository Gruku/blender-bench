import { resolveRunDir } from "@/lib/runsData";
import { serveScene } from "@/lib/serveScene";

export const dynamic = "force-dynamic";

/**
 * Serves a run's scene: raw `scene.glb`, baked `scene.preview.glb`, or the
 * optimised web/proxy companions (`?variant=`). `run` must be a well-formed,
 * existing run id (same traversal discipline as the renders route); file names
 * are fixed server-side so there is no user path segment.
 */
export async function GET(req: Request, { params }: { params: Promise<{ run: string }> }) {
  const { run } = await params;
  const runDir = resolveRunDir(run);
  if (!runDir) return new Response("Not found", { status: 404 });
  return serveScene(req, runDir);
}
