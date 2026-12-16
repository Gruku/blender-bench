import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The route is a thin gate over lib/runSyncEngine (covered there): what is only true HERE is the
// dev gate, the write-header guard on the kick, and the response shapes.
const getRunSyncStatus = vi.fn();
const kickRunSync = vi.fn();
vi.mock("@/lib/runSyncEngine", () => ({
  getRunSyncStatus: () => getRunSyncStatus(),
  kickRunSync: () => kickRunSync(),
}));

const idle = { engine: "running", runners: [], last_cycle_iso: null };

beforeEach(() => {
  getRunSyncStatus.mockReset().mockReturnValue(idle);
  kickRunSync.mockReset().mockReturnValue(true);
});
afterEach(() => {
  delete process.env.BENCH_DEV;
  vi.resetModules();
});

const load = () => import("./route");

// Each case re-imports the route module graph; allow for a loaded machine.
describe("/api/dev/run-sync", { timeout: 30_000 }, () => {
  it("404s both verbs when dev mode is off", async () => {
    const { GET, POST } = await load();
    expect((await GET()).status).toBe(404);
    expect((await POST(new Request("http://x/api/dev/run-sync", { method: "POST", headers: { "x-bench-dev": "1" } }))).status).toBe(404);
    expect(kickRunSync).not.toHaveBeenCalled();
  });

  it("GET returns the engine status uncached", async () => {
    process.env.BENCH_DEV = "1";
    const { GET } = await load();
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(idle);
  });

  it("POST without the dev write header is refused and does not kick", async () => {
    process.env.BENCH_DEV = "1";
    const { POST } = await load();
    expect((await POST(new Request("http://x/api/dev/run-sync", { method: "POST" }))).status).toBe(403);
    expect(kickRunSync).not.toHaveBeenCalled();
  });

  it("POST kicks and returns at once with the current status", async () => {
    process.env.BENCH_DEV = "1";
    const { POST } = await load();
    const response = await POST(new Request("http://x/api/dev/run-sync", { method: "POST", headers: { "x-bench-dev": "1" } }));
    expect(kickRunSync).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({ kicked: true, ...idle });
  });

  it("POST reports kicked:false when this checkout is not eligible to sync", async () => {
    process.env.BENCH_DEV = "1";
    kickRunSync.mockReturnValue(false);
    getRunSyncStatus.mockReturnValue({ engine: "off", runners: [], last_cycle_iso: null });
    const { POST } = await load();
    const response = await POST(new Request("http://x/api/dev/run-sync", { method: "POST", headers: { "x-bench-dev": "1" } }));
    expect(await response.json()).toMatchObject({ kicked: false, engine: "off" });
  });
});
