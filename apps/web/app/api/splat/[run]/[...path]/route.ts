// User intent: serve a run's splat artifacts (streamed SOG LOD tree, sanitized views, sky) to the SPLAT viewer.
import { resolveRunDir } from "@/lib/runsData";
import { serveSplat, splatDirOf } from "@/lib/splatServe";

export const dynamic = "force-dynamic";

/** Only contract files are served (lib/splatContract); model.ply, datasets and status/train json 404. */
export async function GET(req: Request, { params }: { params: Promise<{ run: string; path: string[] }> }) {
  const { run, path: segments } = await params;
  const runDir = resolveRunDir(run);
  if (!runDir) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
  return serveSplat(req, splatDirOf(runDir), segments);
}
