// User intent: one dev-only door for runner content: GET reports the fleet's content/code state,
// POST makes a runner's tasks/ + contestants.yaml match this PC's (launch backstop and SYNC).
// The sync logic lives in lib/runnerContent; the background engine in lib/contentSyncEngine.
import { ensureContentSync, getContentSyncStatus } from "@/lib/contentSyncEngine";
import { devWriteBlocked } from "@/lib/devGuard";
import { defaultRepoRoot } from "@/lib/repoRoot";
import { loadRunnerConnection, loadRunnerConnectionById, loadRunnerRegistry } from "@/lib/runnerConnection";
import { syncRunnerContent } from "@/lib/runnerContent";
import { RUNNER_SELECTOR_PARAM, runnerEnabled } from "@/lib/runnerProxy";
import { RunnerUnreachableError } from "@/lib/runnerPull";

export const dynamic = "force-dynamic";

// An env- or default-sourced connection must land on its registry entry's engine slot (trailing slash, case).
const sameUrl = (a: string, b: string) => a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

const noStore = { "cache-control": "no-store" } as const;

export async function GET() {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(getContentSyncStatus(), { headers: noStore });
}

export async function POST(req: Request) {
  if (!runnerEnabled()) return Response.json({ error: "not found" }, { status: 404 });
  const blocked = devWriteBlocked(req);
  if (blocked) return blocked;
  const selected = new URL(req.url).searchParams.get(RUNNER_SELECTOR_PARAM);
  const connection = selected ? loadRunnerConnectionById(selected) : loadRunnerConnection();
  if (!connection) {
    return Response.json({ error: `unknown runner: ${selected}` }, { status: 404, headers: noStore });
  }
  try {
    const engine = ensureContentSync();
    let result;
    if (engine) {
      // Share the engine's single-flight slot (keyed by registry id) so launch and the watcher never overlap.
      const id = selected ?? loadRunnerRegistry().find((e) => sameUrl(e.url, connection.url))?.id ?? connection.url;
      result = await engine.syncNow(id, connection);
    } else {
      result = await syncRunnerContent({ fetchImpl: fetch, connection, repoRoot: defaultRepoRoot() });
    }
    return Response.json(result, { headers: noStore });
  } catch (error) {
    if (error instanceof RunnerUnreachableError) {
      return Response.json({ error: error.message, runner: error.origin }, { status: 502, headers: noStore });
    }
    return Response.json(
      { error: error instanceof Error ? error.message : "Content sync failed." },
      { status: 500, headers: noStore },
    );
  }
}
