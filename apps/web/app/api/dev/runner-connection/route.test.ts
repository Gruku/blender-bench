import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-runner-route-"));
  process.env.BENCH_RUNNER_CONFIG_FILE = path.join(tempDir, "runner.json");
  process.env.BENCH_DEV = "1";
  delete process.env.BENCH_CONSOLE_URL;
  delete process.env.BENCH_CONSOLE_TOKEN;
});

afterEach(() => {
  delete process.env.BENCH_RUNNER_CONFIG_FILE;
  delete process.env.BENCH_DEV;
  delete process.env.BENCH_CONSOLE_URL;
  delete process.env.BENCH_CONSOLE_TOKEN;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

it("saves connection settings without returning the token", async () => {
  const saved = await POST(new Request("http://site/api/dev/runner-connection", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "http://runner-pc:8765", token: "pairing-secret" }),
  }));
  const summary = await GET(new Request("http://site/api/dev/runner-connection"));

  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({
    url: "http://runner-pc:8765",
    source: "saved",
    token_configured: true,
    editable: true,
  });
  expect(JSON.stringify(await summary.json())).not.toContain("pairing-secret");
});

it("is unavailable outside BENCH_DEV", async () => {
  delete process.env.BENCH_DEV;
  expect((await GET(new Request("http://site/api/dev/runner-connection"))).status).toBe(404);
});

it("returns a useful validation error", async () => {
  const response = await POST(new Request("http://site/api/dev/runner-connection", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "file:///C:/secret", token: "x" }),
  }));

  expect(response.status).toBe(400);
  expect((await response.json()).error).toMatch(/runner URL/i);
});

function post(body: unknown): Promise<Response> {
  return POST(new Request("http://site/api/dev/runner-connection", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

it("adds, lists, activates, and removes runners", async () => {
  await post({ action: "add", name: "Local", url: "http://127.0.0.1:8766" });
  const added = await post({ action: "add", name: "Renderbox", url: "http://192.168.50.20:8765", token: "lan" });
  const body = await added.json() as { runners: { id: string; name: string; active: boolean }[] };
  expect(body.runners.map((r) => r.name)).toEqual(["Local", "Renderbox"]);

  const renderbox = body.runners.find((r) => r.name === "Renderbox")!;
  const activated = await post({ action: "activate", id: renderbox.id });
  const afterActivate = await activated.json() as { active_id: string };
  expect(afterActivate.active_id).toBe(renderbox.id);

  const listed = await (await GET(new Request("http://site/api/dev/runner-connection"))).json() as { runners: { name: string; active: boolean }[] };
  expect(listed.runners.find((r) => r.active)?.name).toBe("Renderbox");

  const removed = await post({ action: "remove", id: renderbox.id });
  const afterRemove = await removed.json() as { runners: { name: string }[] };
  expect(afterRemove.runners.map((r) => r.name)).toEqual(["Local"]);
});

it("carries the active connection url on every registry mutation", async () => {
  // The panel reads `url` straight off each response; a registry-only body blanked
  // its URL state and crashed the render on `url.startsWith`.
  const added = await post({ action: "add", name: "Renderbox", url: "http://192.168.50.20:8765" });
  const addedBody = await added.json() as { url: string; runners: { id: string; name: string }[] };
  expect(addedBody.url).toBe("http://192.168.50.20:8765");

  const renderbox = addedBody.runners.find((r) => r.name === "Renderbox")!;
  const activated = await post({ action: "activate", id: renderbox.id });
  expect((await activated.json() as { url: string }).url).toBe("http://192.168.50.20:8765");

  const removed = await post({ action: "remove", id: renderbox.id });
  expect(typeof (await removed.json() as { url: unknown }).url).toBe("string");
});

it("never leaks a runner token through the registry listing", async () => {
  await post({ action: "add", name: "Renderbox", url: "http://192.168.50.20:8765", token: "lan-secret" });
  expect(JSON.stringify(await (await GET(new Request("http://site/api/dev/runner-connection"))).json())).not.toContain("lan-secret");
});

it("rejects an unknown runner id", async () => {
  const response = await post({ action: "activate", id: "nope" });
  expect(response.status).toBe(400);
  expect((await response.json()).error).toMatch(/unknown runner/i);
});

type HealthRow = { name: string; health: { reachable: boolean; status: string | null } };

it("probes every runner and isolates one that is unreachable", async () => {
  // Degradation is a requirement, not a nicety: a dead runner must report as
  // dead beside the others, never blank the list or fail the response.
  await post({ action: "add", name: "Up", url: "http://up:8765", token: "t" });
  await post({ action: "add", name: "Down", url: "http://down:8765" });

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes("down")) throw new Error("ECONNREFUSED");
    return new Response(
      JSON.stringify({ service: "blender-bench-runner", status: "ok" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }));

  const response = await GET(new Request("http://site/api/dev/runner-connection?health=1"));
  expect(response.status).toBe(200);
  const body = await response.json() as { runners: HealthRow[] };

  expect(body.runners.map((r) => r.name)).toEqual(["Up", "Down"]);
  expect(body.runners.find((r) => r.name === "Up")?.health).toMatchObject({
    reachable: true,
    status: "ok",
  });
  expect(body.runners.find((r) => r.name === "Down")?.health).toMatchObject({ reachable: false });
  vi.unstubAllGlobals();
});

it("sends each runner its own pairing token when probing", async () => {
  await post({ action: "add", name: "Renderbox", url: "http://192.168.50.20:8765", token: "lan-secret" });
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Headers(init?.headers).get("x-blender-bench-token") || "");
    return new Response(JSON.stringify({ service: "blender-bench-runner", status: "ok" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));

  await GET(new Request("http://site/api/dev/runner-connection?health=1"));
  expect(calls).toContain("lan-secret");
  vi.unstubAllGlobals();
});

it("skips probing unless health is requested", async () => {
  await post({ action: "add", name: "Renderbox", url: "http://192.168.50.20:8765" });
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);

  await GET(new Request("http://site/api/dev/runner-connection"));
  expect(fetchMock).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it("reports a console's code verdict, and health=local probes only the loopback console", async () => {
  await post({ action: "add", name: "Local", url: "http://127.0.0.1:8766" });
  await post({ action: "add", name: "Remote", url: "http://192.168.50.20:8765" });
  const probed: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    probed.push(String(input));
    return new Response(JSON.stringify({ service: "blender-bench-runner", status: "ok", code: { state: "stale", reason: "started on a, checkout has b", commits_behind: 1, files: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }));

  const body = await (await GET(new Request("http://site/api/dev/runner-connection?health=local"))).json() as { runners: (HealthRow & { health: { code?: { state: string } | null } })[] };
  expect(probed).toEqual(["http://127.0.0.1:8766/api/health"]);
  expect(body.runners.find((r) => r.name === "Local")?.health.code?.state).toBe("stale");
  expect(body.runners.find((r) => r.name === "Remote")?.health).toMatchObject({ reachable: false, error: "Not probed." });
  vi.unstubAllGlobals();
});
