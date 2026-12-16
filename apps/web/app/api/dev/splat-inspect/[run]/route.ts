// User intent: read-only dev feed for the splat inspector page: shaped views/plan/bench JSON, or a variant's contact sheet.
import fs from "node:fs";
import { resolveRunsDir } from "@/lib/runsDir";
import { runnerEnabled } from "@/lib/runnerProxy";
import { contactPath, loadInspectorData } from "@/lib/splatInspect";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ run: string }> }) {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  const { run } = await ctx.params;
  const variant = new URL(req.url).searchParams.get("contact");
  if (variant) {
    const f = contactPath(resolveRunsDir(), run, variant);
    if (!f) return new Response("Not found", { status: 404 });
    return new Response(new Uint8Array(fs.readFileSync(f)), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
  }
  const data = loadInspectorData(resolveRunsDir(), run);
  if (!data) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(data, { headers: { "cache-control": "no-store" } });
}
