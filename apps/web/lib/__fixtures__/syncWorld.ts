// User intent: one in-memory fake of "a runner behind a hub, plus its LAN TLS listener" so the sync
// engine's selection, transport choice and install logic are tested without any network.
import { createHash } from "node:crypto";
import { vi } from "vitest";
import type { RunnerConnection } from "../runnerConnection";
import { TICKET_HEADER, type SyncContext, type SyncRunner } from "../runSync";
import { PinMismatchError, type LanFetch } from "../syncTransport";

export const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const RUN_A = "task-a__raw-x__r1__20260101-000000";
export const RUN_B = "task-a__raw-x__r2__20260101-000100";

export const hubConnection: RunnerConnection = { url: "https://hub.example/hub/r/arch", token: "op", source: "saved" };
export const runner: SyncRunner = { id: "arch", name: "Renderbox", connection: hubConnection };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export type World = ReturnType<typeof makeWorld>;

export function makeWorld() {
  const world = {
    /** run_id -> path -> text */
    files: {} as Record<string, Record<string, string>>,
    fingerprints: {} as Record<string, string>,
    streamUpload: true as boolean | undefined,
    ticketStatus: 200,
    lan: "up" as "up" | "down" | "pin" | "fail-after-first-file" | "ticket-401-once",
    health: { lan: { tls_port: 8767, firewall: "ok", profile: "Private" } } as unknown,
    calls: { hubBulk: [] as string[], lanBulk: [] as string[], tickets: 0, manifests: 0, puts: [] as string[], seedStates: 0, seedTickets: 0, lanTokenLeaks: [] as string[], hubTicketAuth: [] as string[] },
    /** Seed tickets issued by the hub-proxied runner: ticket -> run id and expiry. */
    seedTickets: new Map<string, { run_id: string; expires: number }>(),
    seedTicketStatus: 200,
    seedTicketTtlMs: 10 * 60_000,
    /** Added to the expires_iso the fake runner reports (a runner clock that disagrees with this PC's); ttl_s is unaffected. */
    seedTicketClockSkewMs: 0,
    /** The runner refuses (401) the seed-route request after this many have passed, once; null = never. */
    seedReject401After: null as number | null,
    /** Seeding: "<path>" -> HTTP status to answer the next PUT of that path with (consumed once). */
    putFail: {} as Record<string, number>,
    /** "<run>/<path>" -> bytes served instead of the manifest's (to provoke a sha mismatch). */
    tamper: {} as Record<string, string>,
    lanTickets: new Set<string>(),
    fetchImpl: undefined as unknown as typeof fetch,
    lanFetch: undefined as unknown as LanFetch,
  };
  let ticketSeq = 0;
  let lanFilesServed = 0;
  let expireNext = false;

  world.fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/hub/api/runners") {
      const entry: Record<string, unknown> = { id: "arch", online: true };
      if (world.streamUpload !== undefined) entry.stream_upload = world.streamUpload;
      return json([entry]);
    }
    const rel = url.pathname.replace("/hub/r/arch", "");
    if (rel === "/api/runs") {
      return json(Object.keys(world.files).map((run_id) => ({ run_id, fingerprint: world.fingerprints[run_id] ?? null })));
    }
    if (rel === "/api/health") return json({ ok: true, ...(world.health as object) });
    if (rel === "/api/sync/ticket" && method === "POST") {
      world.calls.tickets += 1;
      let body: { scope?: string; run_id?: string } | null = null;
      try {
        body = init?.body ? JSON.parse(String(init.body)) : null;
      } catch {
        body = null;
      }
      const seeding = body?.scope === "seed";
      if (seeding) {
        world.calls.seedTickets += 1;
        world.calls.hubTicketAuth.push(String((init?.headers as Record<string, string> | undefined)?.["x-blender-bench-token"]));
        if (world.seedTicketStatus !== 200) return json({ error: "no" }, world.seedTicketStatus);
      } else if (world.ticketStatus !== 200) return json({ error: "no" }, world.ticketStatus);
      const ticket = seeding ? `seed-${(ticketSeq += 1)}` : `ticket-${(ticketSeq += 1)}`;
      if (seeding) world.seedTickets.set(ticket, { run_id: String(body?.run_id), expires: Date.now() + world.seedTicketTtlMs });
      else world.lanTickets.add(ticket);
      return json({
        ticket,
        expires_iso: new Date(Date.now() + world.seedTicketClockSkewMs + (seeding ? world.seedTicketTtlMs : 15 * 60_000)).toISOString(),
        ...(seeding ? { ttl_s: Math.round(world.seedTicketTtlMs / 1000) } : {}),
        lan: [{ host: "192.168.50.20", port: 8767 }],
        cert_sha256: "ab".repeat(32),
        runner_id: "arch",
      });
    }
    const manifest = /^\/api\/runs\/([^/]+)\/files$/.exec(rel);
    if (manifest) {
      world.calls.manifests += 1;
      const id = decodeURIComponent(manifest[1]);
      const entries = world.files[id];
      if (!entries) return json({ error: "unknown" }, 404);
      return json({
        run_id: id,
        files: Object.entries(entries).map(([p, text]) => ({ path: p, bytes: Buffer.byteLength(text), sha256: sha(text) })),
        total_bytes: 0,
      });
    }
    const file = /^\/runs\/([^/]+)\/(.+)$/.exec(rel);
    if (file) {
      world.calls.hubBulk.push(`${decodeURIComponent(file[1])}/${file[2]}`);
      const id = decodeURIComponent(file[1]);
      const relPath = file[2].split("/").map(decodeURIComponent).join("/");
      const text = world.tamper[`${id}/${relPath}`] ?? world.files[id]?.[relPath];
      return text == null ? new Response("missing", { status: 404 }) : new Response(text);
    }
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;

  world.lanFetch = vi.fn(async (target, requestPath, init) => {
    if (world.lan === "pin") throw new PinMismatchError(target.host);
    if (world.lan === "down") throw new Error("ECONNREFUSED");
    if ("x-blender-bench-token" in init.headers) world.calls.lanTokenLeaks.push(requestPath); // an operator/runner token must never ride the LAN
    const seedTicket = world.seedTickets.get(init.headers[TICKET_HEADER]);
    const url0 = new URL(requestPath, "https://lan.invalid");
    if (/\/seed-state$|\/files\//.test(url0.pathname) && url0.pathname.startsWith("/api/runs/")) {
      // seeding routes: only a live seed ticket for exactly this run id
      const forRun = decodeURIComponent(url0.pathname.split("/")[3] ?? "");
      if (!seedTicket || seedTicket.run_id !== forRun || seedTicket.expires <= Date.now()) return new Response("no", { status: 401 });
      if (world.seedReject401After !== null) {
        if (world.seedReject401After <= 0) {
          world.seedReject401After = null;
          return new Response("no", { status: 401 });
        }
        world.seedReject401After -= 1;
      }
    }
    if (seedTicket) {
      const url = url0;
      const stateMatch = /^\/api\/runs\/([^/]+)\/seed-state$/.exec(url.pathname);
      if (stateMatch && (init.method ?? "GET") === "GET") {
        world.calls.seedStates += 1;
        const id = decodeURIComponent(stateMatch[1]);
        const held = world.files[id] ?? {};
        return json({
          run_id: id,
          exists: id in world.files,
          finished: "metrics.json" in held,
          files: url.searchParams.getAll("path").filter((p) => p in held).map((p) => ({ path: p, bytes: Buffer.byteLength(held[p]), sha256: sha(held[p]) })),
        });
      }
      const putMatch = /^\/api\/runs\/([^/]+)\/files\/(.+)$/.exec(url.pathname);
      if (putMatch && init.method === "PUT") {
        const id = decodeURIComponent(putMatch[1]);
        const rel = putMatch[2].split("/").map(decodeURIComponent).join("/");
        const chunks: Buffer[] = [];
        for await (const chunk of init.body as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        world.calls.puts.push(`${id}/${rel}`);
        const forced = world.putFail[rel];
        if (forced !== undefined) {
          delete world.putFail[rel];
          return json({ error: `forced ${forced}` }, forced);
        }
        if (sha(body) !== init.headers["x-content-sha256"] || String(body.length) !== init.headers["content-length"]) return json({ error: "sha256 mismatch" }, 422);
        const held = world.files[id];
        if (held && "metrics.json" in held && held[rel] !== body.toString()) return json({ error: "finished" }, 409);
        (world.files[id] ??= {})[rel] = body.toString();
        world.fingerprints[id] = `seedfp-${world.calls.puts.length}`;
        return json({ status: "written" });
      }
      return new Response("nope", { status: 404 });
    }
    const ticket = init.headers[TICKET_HEADER];
    if (world.lan === "ticket-401-once" && !expireNext && requestPath !== "/api/health") {
      expireNext = true;
      return new Response("no", { status: 401 });
    }
    if (!world.lanTickets.has(ticket)) return new Response("no", { status: 401 });
    if (requestPath === "/api/health") return json({ ok: true });
    const match = /^\/runs\/([^/]+)\/(.+)$/.exec(requestPath);
    if (!match) return new Response("nope", { status: 404 });
    if (world.lan === "fail-after-first-file" && lanFilesServed >= 1) throw new Error("socket hang up");
    lanFilesServed += 1;
    world.calls.lanBulk.push(`${decodeURIComponent(match[1])}/${match[2]}`);
    const id = decodeURIComponent(match[1]);
    const relPath = match[2].split("/").map(decodeURIComponent).join("/");
    const text = world.tamper[`${id}/${relPath}`] ?? world.files[id]?.[relPath];
    return text == null ? new Response("missing", { status: 404 }) : new Response(text);
  }) as unknown as LanFetch;

  return world;
}

export function makeContext(runsDir: string, world: World, over: Partial<SyncContext> = {}): SyncContext {
  return {
    runsDir,
    fetchImpl: world.fetchImpl,
    lanFetch: world.lanFetch,
    now: Date.now,
    stillOwner: () => true,
    claims: new Map(),
    sleep: async () => {},
    ...over,
  };
}
