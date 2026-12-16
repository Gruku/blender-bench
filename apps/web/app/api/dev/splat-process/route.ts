// User intent: the dev-only door behind the /dev/splats PROCESS button — GET the per-run seeding/queue state,
// POST a chosen set of runs to seed onto a runner and queue as splat jobs. Logic lives in lib/splatControl.
import { devWriteBlocked } from "@/lib/devGuard";
import { runnerEnabled } from "@/lib/runnerProxy";
import { getSplatController, SplatSubmitError } from "@/lib/splatControl";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" } as const;

export async function GET() {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(getSplatController().status(), { headers: noStore });
}

export async function POST(req: Request) {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  const blocked = devWriteBlocked(req);
  if (blocked) return blocked;
  let body: { runner_id?: unknown; run_ids?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400, headers: noStore });
  }
  if (typeof body?.runner_id !== "string" || !Array.isArray(body.run_ids) || !body.run_ids.every((r) => typeof r === "string")) {
    return Response.json({ error: "expected {runner_id: string, run_ids: string[]}" }, { status: 400, headers: noStore });
  }
  try {
    const controller = getSplatController();
    const result = controller.submit(body.runner_id, body.run_ids as string[]);
    return Response.json({ ...result, status: controller.status() }, { headers: noStore });
  } catch (error) {
    if (error instanceof SplatSubmitError) return Response.json({ error: error.message }, { status: error.status, headers: noStore });
    throw error;
  }
}
