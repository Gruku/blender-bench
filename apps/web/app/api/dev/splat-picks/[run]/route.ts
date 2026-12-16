// User intent: dev store for "this variant looks best from here" picks made on the splat variant compare page.
import { resolveRunsDir } from "@/lib/runsDir";
import { runnerEnabled } from "@/lib/runnerProxy";
import { addPick, addPosition, readPicks, readPositions, removePick, removePosition } from "@/lib/splatPicks";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ run: string }> };
const gone = () => Response.json({ error: "not found" }, { status: 404 });

export async function GET(_req: Request, ctx: Ctx) {
  if (!runnerEnabled()) return gone();
  const { run } = await ctx.params;
  const dir = resolveRunsDir();
  return Response.json({ picks: readPicks(dir, run), positions: readPositions(dir, run) }, { headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request, ctx: Ctx) {
  if (!runnerEnabled()) return gone();
  const { run } = await ctx.params;
  const body = await req.json().catch(() => null);
  if (body && typeof body === "object" && "position" in body) {
    // a camera saved on its own, without a ranking
    const position = addPosition(resolveRunsDir(), run, (body as { position: unknown }).position);
    return position ? Response.json({ position }) : Response.json({ error: "bad position" }, { status: 400 });
  }
  const pick = addPick(resolveRunsDir(), run, body);
  return pick ? Response.json({ pick }) : Response.json({ error: "bad pick" }, { status: 400 });
}

export async function DELETE(req: Request, ctx: Ctx) {
  if (!runnerEnabled()) return gone();
  const { run } = await ctx.params;
  const q = new URL(req.url).searchParams;
  const position = q.get("position");
  if (position != null) return removePosition(resolveRunsDir(), run, position) ? Response.json({ ok: true }) : gone();
  const view = q.get("view");
  return removePick(resolveRunsDir(), run, view ?? q.get("id") ?? "", view != null) ? Response.json({ ok: true }) : gone();
}
