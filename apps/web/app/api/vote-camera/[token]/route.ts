// User intent: blind-vote twin of /api/camera/[run] - the hero camera by opaque token, never a run id.
import path from "node:path";
import { runsDir } from "@/lib/runsData";
import { serveRedactedJson } from "@/lib/serveArtifact";
import { resolveToken } from "@/lib/voteTokens";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const run = resolveToken(token);
  if (!run) return new Response("Not found", { status: 404 });
  return serveRedactedJson(path.join(runsDir(), run, "renders", "camera.json"), "private, max-age=600");
}
