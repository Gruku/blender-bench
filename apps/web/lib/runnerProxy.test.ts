import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROXY_HEADERS_TIMEOUT_MS, proxyRunner, upstreamRunnerUrl } from "./runnerProxy";

// Point the saved-runner registry at a file that never exists, so an operator's
// real data/runner-connection.json can't override the env runner under test.
beforeEach(() => {
  process.env.BENCH_RUNNER_CONFIG_FILE = path.join(os.tmpdir(), `bench-no-runner-${process.pid}.json`);
});

afterEach(() => {
  delete process.env.BENCH_RUNNER_CONFIG_FILE;
  vi.unstubAllGlobals();
  delete process.env.BENCH_DEV;
  delete process.env.BENCH_CONSOLE_URL;
  delete process.env.BENCH_CONSOLE_TOKEN;
});

it("proxies a job's preview JPEG with the runner token, without the runner selector or a body change", async () => {
  process.env.BENCH_DEV = "1";
  process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:9999";
  process.env.BENCH_CONSOLE_TOKEN = "pairing-secret";
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const fetchMock = vi.fn().mockResolvedValue(new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } }));
  vi.stubGlobal("fetch", fetchMock);
  const response = await proxyRunner(
    new Request("http://site/api/dev/runner/api/jobs/j7/preview?bench_runner=nope&v=1700", { headers: { accept: "image/*" } }),
    ["api", "jobs", "j7", "preview"],
  );
  // An unknown runner id is refused before anything is fetched.
  expect(response.status).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
  const ok = await proxyRunner(
    new Request("http://site/api/dev/runner/api/jobs/j7/preview?v=1700", { headers: { accept: "image/*" } }),
    ["api", "jobs", "j7", "preview"],
  );
  expect(ok.status).toBe(200);
  expect(ok.headers.get("content-type")).toBe("image/jpeg");
  expect(new Uint8Array(await ok.arrayBuffer())).toEqual(jpeg);
  const [url, init] = fetchMock.mock.calls[0];
  expect(String(url)).toBe("http://127.0.0.1:9999/api/jobs/j7/preview?v=1700");
  expect(new Headers(init.headers).get("x-blender-bench-token")).toBe("pairing-secret");
});

it("forwards a byte range and the partial-content headers, so a proxied video can seek", async () => {
  process.env.BENCH_DEV = "1";
  process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:9999";
  const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array(100), {
    status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-99/18434", "accept-ranges": "bytes", "content-length": "100" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  const response = await proxyRunner(new Request("http://site/x", { headers: { range: "bytes=0-99" } }), ["runs", "r1", "splat4d", "video", "orbit_compare.mp4"]);
  expect(response.status).toBe(206);
  expect(response.headers.get("content-range")).toBe("bytes 0-99/18434");
  expect(response.headers.get("accept-ranges")).toBe("bytes");
  expect(new Headers(fetchMock.mock.calls[0][1].headers).get("range")).toBe("bytes=0-99");
});

it("returns 404 without BENCH_DEV before contacting upstream", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const response = await proxyRunner(new Request("http://site/api/dev/runner/api/tasks"), ["api", "tasks"]);
  expect(response.status).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("forwards query, method, body and content type to fixed upstream", async () => {
  process.env.BENCH_DEV = "1";
  process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:9999/base";
  process.env.BENCH_CONSOLE_TOKEN = "pairing-secret";
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
    status: 201, headers: { "content-type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  const response = await proxyRunner(new Request("http://site/x?q=hello", {
    method: "PUT", headers: { "content-type": "application/json" }, body: "{\"x\":1}",
  }), ["api", "thing"]);
  expect(response.status).toBe(201);
  const [url, init] = fetchMock.mock.calls[0];
  expect(String(url)).toBe("http://127.0.0.1:9999/base/api/thing?q=hello");
  expect(init.method).toBe("PUT");
  expect(init.headers.get("x-blender-bench-token")).toBe("pairing-secret");
  expect(new TextDecoder().decode(init.body)).toBe('{"x":1}');
});

it("returns an actionable 502 when runner is offline", async () => {
  process.env.BENCH_DEV = "1";
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const response = await proxyRunner(new Request("http://site/x"), ["api", "tasks"]);
  expect(response.status).toBe(502);
  // The error names the unreachable origin so the UI can show "console
  // unreachable at <url>" without a second round-trip.
  const body = await response.json();
  expect(body.error).toMatch(/^runner service unavailable at http/);
  expect(body.runner).toBeTruthy();
});

it("gives up on a runner that never sends headers (hub says online, box is off)", async () => {
  process.env.BENCH_DEV = "1";
  vi.useFakeTimers();
  try {
    vi.stubGlobal("fetch", vi.fn((_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })));
    const pending = proxyRunner(new Request("http://site/x"), ["api", "contestants"]);
    await vi.advanceTimersByTimeAsync(PROXY_HEADERS_TIMEOUT_MS);
    const response = await pending;
    expect(response.status).toBe(502);
    expect((await response.json()).error).toMatch(/did not answer in 30 s/);
  } finally {
    vi.useRealTimers();
  }
});

describe("upstreamRunnerUrl", () => {
  it("encodes individual path segments", () => {
    expect(upstreamRunnerUrl(["api", "runs", "a b"]).pathname).toBe("/api/runs/a%20b");
  });
});

describe("runner selector", () => {
  function writeRegistry() {
    fs.writeFileSync(process.env.BENCH_RUNNER_CONFIG_FILE!, JSON.stringify({
      version: 2,
      active_id: "local",
      runners: [
        { id: "local", name: "Local", url: "http://127.0.0.1:8766", token: "local-secret" },
        { id: "far", name: "Far", url: "https://hub.example/hub/r/far", token: "hub-secret" },
      ],
    }));
  }
  afterEach(() => fs.rmSync(process.env.BENCH_RUNNER_CONFIG_FILE ?? "", { force: true }));

  it("targets the selected runner with its own token and strips the selector", async () => {
    process.env.BENCH_DEV = "1";
    writeRegistry();
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await proxyRunner(new Request("http://site/x?bench_runner=far&q=1"), ["api", "runs"]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://hub.example/hub/r/far/api/runs?q=1");
    expect(init.headers.get("x-blender-bench-token")).toBe("hub-secret");
  });

  it("uses the active runner without a selector", async () => {
    process.env.BENCH_DEV = "1";
    writeRegistry();
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await proxyRunner(new Request("http://site/x"), ["api", "runs"]);
    expect(String(fetchMock.mock.calls[0][0])).toBe("http://127.0.0.1:8766/api/runs");
  });

  it("refuses an unknown runner id without contacting anything", async () => {
    process.env.BENCH_DEV = "1";
    writeRegistry();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await proxyRunner(new Request("http://site/x?bench_runner=nope"), ["api", "runs"]);
    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
