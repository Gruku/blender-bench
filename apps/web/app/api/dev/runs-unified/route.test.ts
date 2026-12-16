import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The route is a thin shell over loadUnifiedRuns (covered in runsUnified.test.ts).
 * What is only true HERE: the dev gate, the query-param contract, and that a
 * thrown core never becomes an unhandled 500-with-stack.
 */

const loadUnifiedRuns = vi.fn();

vi.mock("@/lib/runsUnified", () => ({ loadUnifiedRuns: (...args: unknown[]) => loadUnifiedRuns(...args) }));
vi.mock("@/lib/runnerConnection", () => ({
  loadRunnerConnection: () => ({ url: "http://runner-pc:8765", token: "t", source: "saved" }),
  loadRunnerRegistry: () => ([
    { id: "a", name: "Renderbox", url: "http://runner-pc:8765", token: "t", source: "saved" },
    { id: "environment", name: "local", url: "http://127.0.0.1:8766", token: "", source: "environment" },
  ]),
}));

let repoRoot = "";

beforeEach(() => {
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-unified-route-"));
  process.env.BENCH_REPO_ROOT = repoRoot;
  loadUnifiedRuns.mockReset();
  loadUnifiedRuns.mockResolvedValue({
    runs: [],
    coverage: [],
    target: 3,
    runnerReachable: true,
    notice: null,
  });
});

afterEach(() => {
  fs.rmSync(repoRoot, { recursive: true, force: true });
  delete process.env.BENCH_DEV;
  delete process.env.BENCH_REPO_ROOT;
  vi.resetModules();
});

async function get(url = "http://localhost/api/dev/runs-unified") {
  const { GET } = await import("./route");
  return GET(new Request(url));
}

describe("GET /api/dev/runs-unified", () => {
  it("404s when dev mode is off", async () => {
    // Same gate as the sibling dev routes — this must never be reachable in prod.
    delete process.env.BENCH_DEV;

    const response = await get();

    expect(response.status).toBe(404);
    expect(loadUnifiedRuns).not.toHaveBeenCalled();
  });

  it("returns the unified payload when dev mode is on", async () => {
    process.env.BENCH_DEV = "1";

    const response = await get();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ runs: [], target: 3 });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("passes the n query param through as the coverage target", async () => {
    process.env.BENCH_DEV = "1";

    await get("http://localhost/api/dev/runs-unified?n=5");

    expect(loadUnifiedRuns).toHaveBeenCalledWith(expect.objectContaining({ target: 5 }));
  });

  it("ignores a non-numeric or absurd n rather than trusting it", async () => {
    process.env.BENCH_DEV = "1";

    await get("http://localhost/api/dev/runs-unified?n=nonsense");
    expect(loadUnifiedRuns).toHaveBeenCalledWith(expect.objectContaining({ target: undefined }));

    loadUnifiedRuns.mockClear();
    await get("http://localhost/api/dev/runs-unified?n=-3");
    expect(loadUnifiedRuns).toHaveBeenCalledWith(expect.objectContaining({ target: undefined }));
  });

  it("is read-only: it never asks the core to download", async () => {
    process.env.BENCH_DEV = "1";

    await get("http://localhost/api/dev/runs-unified?autopull=1");

    expect(loadUnifiedRuns).toHaveBeenCalledWith(expect.not.objectContaining({ autoPull: expect.anything() }));
  });

  it("source=all fans out across every registered runner", async () => {
    process.env.BENCH_DEV = "1";

    await get("http://localhost/api/dev/runs-unified?source=all");

    expect(loadUnifiedRuns).toHaveBeenCalledWith(expect.objectContaining({
      runners: [
        { id: "a", name: "Renderbox", connection: { url: "http://runner-pc:8765", token: "t", source: "saved" } },
        { id: "environment", name: "local", connection: { url: "http://127.0.0.1:8766", token: "", source: "environment" } },
      ],
    }));
  });

  it("defaults to the active runner only — opting in is the operator's choice", async () => {
    process.env.BENCH_DEV = "1";

    await get();

    expect(loadUnifiedRuns).toHaveBeenCalledWith(
      expect.objectContaining({ runners: undefined }),
    );
  });

  it("an empty registry falls back to the active runner rather than showing less", async () => {
    // "All" must never show strictly fewer runs than "active". With nothing
    // saved and no BENCH_CONSOLE_URL, the registry is empty while
    // loadRunnerConnection still resolves a real default console — passing []
    // would silently drop it and shrink the matrix with no explanation.
    vi.resetModules();
    vi.doMock("@/lib/runnerConnection", () => ({
      loadRunnerConnection: () => ({ url: "http://127.0.0.1:8765", token: "", source: "default" }),
      loadRunnerRegistry: () => [],
    }));
    process.env.BENCH_DEV = "1";

    const { GET } = await import("./route");
    await GET(new Request("http://localhost/api/dev/runs-unified?source=all"));

    expect(loadUnifiedRuns).toHaveBeenCalledWith(expect.objectContaining({ runners: undefined }));
  });

  it("a thrown core becomes a 500 with a message, not an unhandled rejection", async () => {
    process.env.BENCH_DEV = "1";
    loadUnifiedRuns.mockRejectedValue(new Error("disk exploded"));

    const response = await get();

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("disk exploded") });
  });
});

describe("GET /api/dev/runs-unified coalescing", () => {
  it("shares one listing between requests that arrive while it is in flight, then lists afresh", async () => {
    process.env.BENCH_DEV = "1";
    let release: (value: unknown) => void = () => {};
    loadUnifiedRuns.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const { GET } = await import("./route");
    const url = "http://localhost/api/dev/runs-unified?source=all";
    const first = GET(new Request(url));
    const second = GET(new Request(url));
    await Promise.resolve();
    release({ runs: [], coverage: [], target: 3, runnerReachable: true, notice: null, runnerStatus: [] });
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(loadUnifiedRuns).toHaveBeenCalledTimes(1);

    await GET(new Request(url));
    expect(loadUnifiedRuns).toHaveBeenCalledTimes(2);
  });
});

describe("GET /api/dev/runs-unified listings", () => {
  it("returns the runners' own listings only when listings=1, from the same shared pass", async () => {
    process.env.BENCH_DEV = "1";
    loadUnifiedRuns.mockResolvedValue({ runs: [], coverage: [], target: 3, runnerReachable: true, notice: null, runnerStatus: [],
      listings: [{ id: "a", name: "Renderbox", url: "http://runner-pc:8765", reachable: true, runs: [{ run_id: "r1" }] }] });
    const plain = await (await get("http://localhost/api/dev/runs-unified?source=all")).json();
    expect(plain.listings).toBeUndefined();
    const withListings = await (await get("http://localhost/api/dev/runs-unified?source=all&listings=1")).json();
    expect(withListings.listings).toEqual([{ id: "a", name: "Renderbox", url: "http://runner-pc:8765", reachable: true, runs: [{ run_id: "r1" }] }]);
    expect(loadUnifiedRuns).toHaveBeenLastCalledWith(expect.objectContaining({ includeListings: true }));
  });
});
