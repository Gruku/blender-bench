import path from "node:path";
import { runsDir } from "@/lib/runsData";
import { resolveToken } from "@/lib/voteTokens";
import { serveScene } from "@/lib/serveScene";

export const dynamic = "force-dynamic";

/**
 * Blind-vote GLB server: resolves an opaque `token` to a run id (so the URL never
 * leaks the model slug), then streams its raw/baked GLB or optimised companion.
 * Files are fixed allowlisted names, never a user path segment; unknown/missing
 * files 404.
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  const run = resolveToken(token);
  if (!run) return new Response("Not found", { status: 404 });

  return serveScene(req, path.join(runsDir(), run), { blind: true });
}
