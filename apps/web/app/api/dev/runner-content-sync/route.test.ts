// User intent: the content-sync door is dev-only, POST needs the dev write header, and GET reports the fleet status shape.
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

afterEach(() => vi.unstubAllEnvs());

describe("/api/dev/runner-content-sync", () => {
  it("404s without BENCH_DEV", async () => {
    vi.stubEnv("BENCH_DEV", "");
    expect((await GET()).status).toBe(404);
    expect((await POST(new Request("http://x/api/dev/runner-content-sync", { method: "POST" }))).status).toBe(404);
  });

  it("403s a POST without the dev header", async () => {
    vi.stubEnv("BENCH_DEV", "1");
    const res = await POST(new Request("http://x/api/dev/runner-content-sync", { method: "POST" }));
    expect(res.status).toBe(403);
  });

  it("GET returns the status shape", async () => {
    vi.stubEnv("BENCH_DEV", "1");
    vi.stubEnv("BENCH_REPO_ROOT", process.cwd()); // a worktree or primary: either way the shape is the same
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(["running", "standby", "off"]).toContain(body.engine);
    expect(Array.isArray(body.runners)).toBe(true);
    expect(typeof body.content_synced_total).toBe("number");
    expect(body.local).toHaveProperty("hash");
    expect(body.master).toHaveProperty("revision");
  });
});
