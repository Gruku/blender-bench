// User intent: serve one splat_bench variant's LOD tree (plus views/sky/camera) to the real splat viewer, so bench
// variants can be compared side by side on /dev/splats/<run>/compare. Dev only, same file allowlist as /api/splat.
import path from "node:path";
import fs from "node:fs";
import { resolveRunsDir } from "@/lib/runsDir";
import { runnerEnabled } from "@/lib/runnerProxy";
import { SAFE_SEGMENT } from "@/lib/splatInspect";
import { serveSplat } from "@/lib/splatServe";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ run: string; variant: string; path: string[] }> }) {
  if (!runnerEnabled()) return new Response("Not found", { status: 404 });
  const { run, variant, path: segments } = await ctx.params;
  const ok = (s: string) => SAFE_SEGMENT.test(s) && !s.includes("..");
  if (!ok(run) || !ok(variant)) return new Response("Not found", { status: 404 });
  const runDir = path.join(resolveRunsDir(), run);
  const dir = path.join(runDir, "splat_bench", variant);
  if (!fs.existsSync(dir)) return new Response("Not found", { status: 404 });
  return serveSplat(req, dir, segments, { runDir });
}
