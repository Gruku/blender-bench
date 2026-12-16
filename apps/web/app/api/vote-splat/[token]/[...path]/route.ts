// User intent: blind-vote twin of /api/splat/[run] - splat artifacts by opaque token, never a run id. With
// BENCH_ASSET_SECRET set the booth uses a stable secret-keyed id instead (lib/splatKey), so the CDN can cache it.
import path from "node:path";
import { runsDir } from "@/lib/runsData";
import { resolveToken } from "@/lib/voteTokens";
import { serveSplat, splatDirOf } from "@/lib/splatServe";
import { isBlindSplatId, resolveBlindSplat, SPLAT_CORS_HEADERS } from "@/lib/splatKey";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ token: string; path: string[] }> }) {
  const { token, path: segments } = await params;
  const root = runsDir();
  if (isBlindSplatId(token)) {
    const run = resolveBlindSplat(token, root);
    if (!run) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store", ...SPLAT_CORS_HEADERS } });
    return serveSplat(req, splatDirOf(path.join(root, run)), segments, { blind: true, immutable: true });
  }
  const run = resolveToken(token);
  if (!run) return new Response("Not found", { status: 404 });
  return serveSplat(req, splatDirOf(path.join(root, run)), segments, { blind: true });
}
