// User intent: one dev-only door for choosing which runner Eval Lab talks to —
// the operator must always be able to see every runner and repoint at will,
// because an env-pinned connection once left the LAN Eval Lab unable to reach
// the real runner at all.
import {
  addRunner,
  loadRunnerRegistry,
  removeRunner,
  runnerConnectionSummary,
  runnerRegistrySummary,
  saveRunnerConnection,
  setActiveRunner,
  type RunnerEntry,
  type RunnerRegistrySummary,
} from "@/lib/runnerConnection";
import { parseConsoleCode, type ConsoleCodeReport } from "@/lib/consoleCode";
import { isLoopbackUrl } from "@/lib/runnerMark";

export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" } as const;

const PROBE_TIMEOUT_MS = 4000;

export type RunnerHealthProbe = {
  reachable: boolean;
  status: string | null;
  error: string | null;
  /** Which code the console loaded vs the checkout (its health "code"); null when it doesn't say. */
  code?: ConsoleCodeReport | null;
};

/** Probe one runner. Always resolves — a runner's failure is data, not an exception. */
async function probeRunner(entry: RunnerEntry): Promise<RunnerHealthProbe> {
  try {
    const url = new URL(entry.url);
    url.pathname = `${url.pathname.replace(/\/$/, "")}/api/health`;
    const headers = new Headers({ accept: "application/json" });
    if (entry.token) headers.set("x-blender-bench-token", entry.token);
    const response = await fetch(url, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      return {
        reachable: true,
        status: null,
        error: response.status === 401
          ? "Pairing token rejected."
          : `Health check failed (${response.status}).`,
      };
    }
    const body = await response.json() as { service?: string; status?: string; code?: unknown };
    if (body?.service !== "blender-bench-runner") {
      return { reachable: true, status: null, error: "Not a Blender-Bench runner." };
    }
    return { reachable: true, status: body.status ?? null, error: null, code: parseConsoleCode(body) };
  } catch (error) {
    return {
      reachable: false,
      status: null,
      error: error instanceof Error ? error.message : "Runner is unreachable.",
    };
  }
}

/** Probe every runner concurrently; one failure never sinks the others. */
async function probeAll(localOnly = false): Promise<Record<string, RunnerHealthProbe>> {
  const entries = loadRunnerRegistry().filter((entry) => !localOnly || isLoopbackUrl(entry.url));
  const probes = await Promise.all(entries.map(async (entry) => [entry.id, await probeRunner(entry)] as const));
  return Object.fromEntries(probes);
}

/** Every response carries the active-connection fields alongside the registry.
 *
 * A registry-only body omits `url`/`source`, and the panel reads `url` straight
 * off the response — returning the bare registry from add/activate/remove blanked
 * the client's URL state and crashed the panel on the next render.
 */
function withConnection(registry: RunnerRegistrySummary) {
  return { ...runnerConnectionSummary(), ...registry };
}

function unavailable() {
  return Response.json({ error: "not found" }, { status: 404 });
}

function bad(message: string) {
  return Response.json({ error: message }, { status: 400, headers: noStore });
}

/** Active connection (legacy shape) plus the full registry. Never includes tokens.
 *
 * `?health=1` additionally probes every runner. Opt-in because a plain settings
 * read must not pay N network round-trips. `?health=local` probes only the loopback
 * console (the Eval Lab's stale-code notice), so it never waits on a remote runner.
 */
export async function GET(request: Request) {
  if (process.env.BENCH_DEV !== "1") return unavailable();
  const registry = runnerRegistrySummary();
  const healthParam = new URL(request.url).searchParams.get("health");
  const wantHealth = healthParam === "1" || healthParam === "local";
  if (!wantHealth) {
    return Response.json({ ...runnerConnectionSummary(), ...registry }, { headers: noStore });
  }
  const health = await probeAll(healthParam === "local");
  return Response.json(
    {
      ...runnerConnectionSummary(),
      ...registry,
      runners: registry.runners.map((runner) => ({
        ...runner,
        health: health[runner.id] ?? { reachable: false, status: null, error: "Not probed." },
      })),
    },
    { headers: noStore },
  );
}

export async function POST(request: Request) {
  if (process.env.BENCH_DEV !== "1") return unavailable();
  try {
    const body = await request.json() as {
      action?: unknown;
      id?: unknown;
      name?: unknown;
      url?: unknown;
      token?: unknown;
      clear_token?: unknown;
    };

    if (body.action !== undefined && typeof body.action !== "string") {
      return bad("action must be a string.");
    }

    if (body.action === "add") {
      if (typeof body.url !== "string") return bad("Runner URL is required.");
      if (body.name !== undefined && typeof body.name !== "string") {
        return bad("Runner name must be a string.");
      }
      if (body.token !== undefined && typeof body.token !== "string") {
        return bad("Pairing token must be a string.");
      }
      return Response.json(
        withConnection(addRunner({ name: body.name, url: body.url, token: body.token })),
        { headers: noStore },
      );
    }

    if (body.action === "activate" || body.action === "remove") {
      if (typeof body.id !== "string") return bad("Runner id is required.");
      const summary = body.action === "activate"
        ? setActiveRunner(body.id)
        : removeRunner(body.id);
      return Response.json(withConnection(summary), { headers: noStore });
    }

    if (body.action !== undefined) return bad(`Unknown action: ${body.action}`);

    // Legacy: update the active runner in place.
    if (typeof body.url !== "string") return bad("Runner URL is required.");
    if (body.token !== undefined && typeof body.token !== "string") {
      return bad("Pairing token must be a string.");
    }
    if (body.clear_token !== undefined && typeof body.clear_token !== "boolean") {
      return bad("clear_token must be a boolean.");
    }
    const summary = saveRunnerConnection({
      url: body.url,
      token: typeof body.token === "string" && body.token ? body.token : undefined,
      clearToken: body.clear_token === true,
    });
    return Response.json(summary, { headers: noStore });
  } catch (error) {
    return bad(error instanceof Error ? error.message : "Could not save runner connection.");
  }
}
