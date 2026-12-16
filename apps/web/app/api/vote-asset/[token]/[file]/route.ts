import path from "node:path";
import { resolveRunDir } from "@/lib/runsData";
import { resolveToken } from "@/lib/voteTokens";
import { serveRender } from "@/lib/serveArtifact";

export const dynamic = "force-dynamic";

/**
 * Blind-vote media server: resolves an opaque `token` to a run id (so the URL
 * never leaks the model slug), then serves `renders/<file>` through the shared
 * serveArtifact helper — same filename whitelist, traversal guard, and HTTP
 * Range support as the public renders route.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ token: string; file: string }> },
) {
  const { token, file } = await params;

  const run = resolveToken(token);
  if (!run) return new Response("Not found", { status: 404 });

  // The archive too: the "Scene before animation" still can belong to a source that has since been archived.
  const dir = resolveRunDir(run);
  if (!dir) return new Response("Not found", { status: 404 });
  return serveRender(path.join(dir, "renders"), file, req);
}
