import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The route is a thin gate over lib/splatControl (covered there): what is only true HERE is the dev gate,
// the write-header guard, body validation and the response shapes.
const submit = vi.fn();
const status = vi.fn();
vi.mock("@/lib/splatControl", async () => {
  class SplatSubmitError extends Error {
    constructor(public readonly status: number, message: string) {
      super(message);
    }
  }
  return { SplatSubmitError, getSplatController: () => ({ submit, status }) };
});

beforeEach(() => {
  submit.mockReset().mockReturnValue({ accepted: ["a__b"], already: [], rejected: [] });
  status.mockReset().mockReturnValue({ active: true, entries: [] });
});
afterEach(() => {
  delete process.env.BENCH_DEV;
  vi.resetModules();
});

const load = () => import("./route");
const post = (body: unknown, headers: Record<string, string> = { "x-bench-dev": "1" }) =>
  new Request("http://x/api/dev/splat-process", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("/api/dev/splat-process", { timeout: 30_000 }, () => {
  it("404s both verbs when dev mode is off", async () => {
    const { GET, POST } = await load();
    expect((await GET()).status).toBe(404);
    expect((await POST(post({ runner_id: "r", run_ids: ["a__b"] }))).status).toBe(404);
    expect(submit).not.toHaveBeenCalled();
  });

  it("GET returns the controller status uncached", async () => {
    process.env.BENCH_DEV = "1";
    const { GET } = await load();
    const response = await GET();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ active: true, entries: [] });
  });

  it("POST without the dev write header is refused with 403 and queues nothing", async () => {
    process.env.BENCH_DEV = "1";
    const { POST } = await load();
    expect((await POST(post({ runner_id: "r", run_ids: ["a__b"] }, {}))).status).toBe(403);
    expect(submit).not.toHaveBeenCalled();
  });

  it("POST validates the body", async () => {
    process.env.BENCH_DEV = "1";
    const { POST } = await load();
    expect((await POST(post("not json"))).status).toBe(400);
    expect((await POST(post({ runner_id: 3, run_ids: [] }))).status).toBe(400);
    expect((await POST(post({ runner_id: "r", run_ids: [1] }))).status).toBe(400);
    expect(submit).not.toHaveBeenCalled();
  });

  it("POST submits and returns the split plus the status", async () => {
    process.env.BENCH_DEV = "1";
    const { POST } = await load();
    const response = await POST(post({ runner_id: "arch", run_ids: ["a__b"] }));
    expect(submit).toHaveBeenCalledWith("arch", ["a__b"]);
    expect(await response.json()).toEqual({ accepted: ["a__b"], already: [], rejected: [], status: { active: true, entries: [] } });
  });

  it("maps a controller refusal to its status code", async () => {
    process.env.BENCH_DEV = "1";
    const { SplatSubmitError } = await import("@/lib/splatControl");
    submit.mockImplementation(() => {
      throw new SplatSubmitError(404, "unknown runner: ghost");
    });
    const { POST } = await load();
    const response = await POST(post({ runner_id: "ghost", run_ids: ["a__b"] }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "unknown runner: ghost" });
  });
});
