import { loadRunnerConnection, loadRunnerRegistry } from "@/lib/runnerConnection";
import { runnerEnabled } from "@/lib/runnerProxy";
import { loadUnifiedRuns, type RunnerRef, type UnifiedRunsResult } from "@/lib/runsUnified";

/**
 * User intent: one READ-ONLY endpoint that answers "what runs do we have?" across the
 * local library AND the runners (the background sync engine downloads; this never does), and annotating each with prompt drift + how covered its cell is.
 *
 * Thin shell by design — the logic lives in lib/runsUnified.ts so it can be
 * tested against a temp repo root with an injected fetch.
 */

export const dynamic = "force-dynamic";

/** A caller-supplied N must be a sane positive integer or be ignored entirely. */
function parseTarget(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) return undefined;
  return value;
}

/**
 * `source=all` lists across every registered runner; anything else keeps the
 * active-runner view. Opt-in on purpose — the default must not change under an
 * operator who never asked for a fleet view.
 */
function parseRunners(raw: string | null): RunnerRef[] | undefined {
  if (raw !== "all") return undefined;
  const registry = loadRunnerRegistry().map((entry) => ({
    id: entry.id,
    name: entry.name,
    connection: { url: entry.url, token: entry.token, source: entry.source },
  }));
  // An empty registry is not a fleet of zero. loadRunnerConnection still
  // resolves a default console, so passing [] would drop it and make "all" show
  // strictly FEWER runs than "active" — the one thing this view must never do.
  return registry.length ? registry : undefined;
}

/**
 * Requests that arrive while an identical listing is in flight share it. One Eval Lab refresh
 * plus a second tab (or the phone) used to list every runner twice at once, doubling the hub
 * round trips and the local scan.
 */
const inflight = new Map<string, Promise<UnifiedRunsResult>>();

function sharedListing(key: string, load: () => Promise<UnifiedRunsResult>): Promise<UnifiedRunsResult> {
  const running = inflight.get(key);
  if (running) return running;
  const started = load().finally(() => inflight.delete(key));
  inflight.set(key, started);
  return started;
}

export async function GET(request: Request) {
  if (!runnerEnabled()) {
    return Response.json({ error: "not found" }, { status: 404 });
  }

  const params = new URL(request.url).searchParams;

  try {
    const connection = loadRunnerConnection();
    const runners = parseRunners(params.get("source"));
    const target = parseTarget(params.get("n"));
    // The registry is part of the key, so a runner added or switched mid-flight never gets a stale answer.
    const key = JSON.stringify([connection.url, connection.token, runners?.map((r) => [r.id, r.connection.url, r.connection.token]) ?? null, target ?? null]);
    // Listings are always gathered (they cost nothing extra) so callers with and without them share one pass.
    const { listings, ...result } = await sharedListing(key, () => loadUnifiedRuns({ fetchImpl: fetch, connection, runners, target, includeListings: true }));
    const body = params.get("listings") === "1" ? { ...result, listings } : result;
    return Response.json(body, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    // An unreachable runner is NOT an error here — loadUnifiedRuns degrades to
    // local runs plus a notice. Reaching this means something genuinely broke.
    return Response.json(
      { error: error instanceof Error ? error.message : "Could not load runs." },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  }
}
