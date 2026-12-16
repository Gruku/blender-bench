// User intent: the dev-only door behind "TAKE THIS PC'S RUNS" — GET what is being sent to each runner, POST to
// switch it for one runner. Logic lives in lib/splatFeeder.
import { devWriteBlocked } from "@/lib/devGuard";
import { runnerEnabled } from "@/lib/runnerProxy";
import { runSyncEligible } from "@/lib/runSyncEngine";
import { getSplatFeeder } from "@/lib/splatFeeder";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" } as const;

export async function GET(req: Request) {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  const ids = new URL(req.url).searchParams.getAll("runner_id");
  return Response.json(getSplatFeeder().status(ids), { headers: noStore });
}

export async function POST(req: Request) {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  const blocked = devWriteBlocked(req);
  if (blocked) return blocked;
  const body = (await req.json().catch(() => null)) as { runner_id?: unknown; enabled?: unknown } | null;
  if (typeof body?.runner_id !== "string" || typeof body.enabled !== "boolean") {
    return Response.json({ error: "expected {runner_id: string, enabled: boolean}" }, { status: 400, headers: noStore });
  }
  // The same rule as run sync: only the primary checkout's dev server moves runs.
  if (body.enabled && !runSyncEligible()) return Response.json({ error: "this server does not sync runs, so it cannot send them" }, { status: 409, headers: noStore });
  getSplatFeeder().setEnabled(body.runner_id, body.enabled);
  return Response.json(getSplatFeeder().status([body.runner_id]), { headers: noStore });
}
