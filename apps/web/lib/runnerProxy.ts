import { loadRunnerConnection, loadRunnerConnectionById, type RunnerConnection } from "./runnerConnection";

/**
 * Query parameter that picks a registered runner other than the active one, so
 * ALL RUNNERS views can open/publish/delete a run where it lives. Stripped
 * before forwarding; the console never sees it.
 */
export const RUNNER_SELECTOR_PARAM = "bench_runner";

/** Wait for a runner's response headers; generous for hub relays and big uploads. */
export const PROXY_HEADERS_TIMEOUT_MS = 30_000;

export function runnerEnabled(): boolean {
  return process.env.BENCH_DEV === "1";
}

export function upstreamRunnerUrl(
  parts: string[],
  search = "",
  connection: RunnerConnection = loadRunnerConnection(),
): URL {
  const base = new URL(connection.url);
  const prefix = base.pathname.replace(/\/$/, "");
  base.pathname = `${prefix}/${parts.map(encodeURIComponent).join("/")}`;
  base.search = search;
  return base;
}

export async function proxyRunner(req: Request, parts: string[]): Promise<Response> {
  if (!runnerEnabled()) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  const incoming = new URL(req.url);
  const selected = incoming.searchParams.get(RUNNER_SELECTOR_PARAM);
  incoming.searchParams.delete(RUNNER_SELECTOR_PARAM);
  const connection = selected ? loadRunnerConnectionById(selected) : loadRunnerConnection();
  if (!connection) {
    return Response.json({ error: `unknown runner: ${selected}` }, { status: 404, headers: { "cache-control": "no-store" } });
  }
  const upstream = upstreamRunnerUrl(parts, incoming.search, connection);
  const headers = new Headers();
  const contentType = req.headers.get("content-type");
  const accept = req.headers.get("accept");
  // Range: a <video> can only seek in a file served with byte ranges (the 4D splat's side-by-side MP4s).
  const range = req.headers.get("range");
  if (contentType) headers.set("content-type", contentType);
  if (accept) headers.set("accept", accept);
  if (range) headers.set("range", range);
  if (connection.token) headers.set("x-blender-bench-token", connection.token);
  // The hub can report a powered-off runner online and hold the relay open
  // forever. Cap the wait for response headers only, so a slow body (an
  // artifact download) still streams to the end.
  const headersDeadline = new AbortController();
  const timer = setTimeout(() => headersDeadline.abort(), PROXY_HEADERS_TIMEOUT_MS);
  try {
    const response = await fetch(upstream, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      cache: "no-store",
      redirect: "manual",
      signal: headersDeadline.signal,
    });
    clearTimeout(timer);
    const outgoing = new Headers({ "cache-control": "no-store" });
    for (const name of ["content-type", "content-disposition", "content-range", "accept-ranges", "content-length"]) {
      const value = response.headers.get(name);
      if (value) outgoing.set(name, value);
    }
    return new Response(response.body, { status: response.status, headers: outgoing });
  } catch {
    clearTimeout(timer);
    const timedOut = headersDeadline.signal.aborted;
    return Response.json(
      {
        error: timedOut
          ? `runner at ${upstream.origin} did not answer in ${PROXY_HEADERS_TIMEOUT_MS / 1000} s`
          : `runner service unavailable at ${upstream.origin}`,
        runner: upstream.origin,
      },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
}
