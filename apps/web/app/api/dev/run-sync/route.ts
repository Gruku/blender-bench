// User intent: one dev-only door to the background run sync — GET its progress for the Eval Lab strip,
// POST to kick it (SYNC NOW). Logic lives in lib/runSyncEngine; this only gates and shapes.
import { devWriteBlocked } from "@/lib/devGuard";
import { runnerEnabled } from "@/lib/runnerProxy";
import { getRunSyncStatus, kickRunSync } from "@/lib/runSyncEngine";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" } as const;

export async function GET() {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(getRunSyncStatus(), { headers: noStore });
}

export async function POST(req: Request) {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  const blocked = devWriteBlocked(req);
  if (blocked) return blocked;
  const started = kickRunSync();
  return Response.json({ kicked: started, ...getRunSyncStatus() }, { headers: noStore });
}
