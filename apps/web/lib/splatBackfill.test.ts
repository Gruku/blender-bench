// User intent: the passive-splatting status line tells the operator what a runner is doing and why not, and the
// remote control talks to the runner proxy with the dev header (never to a console directly).
import { describe, expect, it, vi } from "vitest";
import { describeBackfill, fmtHours, readBackfill, writeBackfill, type BackfillStatus } from "./splatBackfill";

const base = (over: Partial<BackfillStatus> = {}): BackfillStatus => ({
  enabled: true, state: "waiting", making: null, finishing_after_off: false, reason: null, next_run: null, remaining: 12,
  done_this_session: 0, done: [], skipped: [], skipped_count: 0, ...over,
});

describe("describeBackfill", () => {
  it("says what is being made, running or queued", () => {
    const running = describeBackfill(base({ state: "making", making: { job_id: "j1", run_id: "run-a", state: "running" }, done_this_session: 2 }));
    expect(running.tone).toBe("busy");
    expect(running.text).toContain("Making the splat of run-a");
    expect(running.text).toContain("12 left");
    expect(running.text).toContain("2 made this session");
    expect(describeBackfill(base({ state: "making", making: { job_id: "j1", run_id: "run-a", state: "pending" } })).text).toContain("queued, waiting its turn");
  });
  it("says a splat still finishes after switching off", () => {
    const line = describeBackfill(base({ enabled: false, state: "making", finishing_after_off: true, making: { job_id: "j1", run_id: "run-a", state: "running" } }));
    expect(line.text).toContain("Passive splatting is off: this one finishes, then it stops.");
  });
  it("says how many runs could get a splat while off", () => {
    expect(describeBackfill(base({ enabled: false, state: "off", remaining: 293 })).text).toBe("Off. 293 runs could get a splat.");
    expect(describeBackfill(base({ enabled: false, state: "off", remaining: 1 })).text).toContain("1 run could");
    expect(describeBackfill(base({ enabled: false, state: "off", remaining: 0 })).text).toBe("Off.");
  });
  it("gives the reason it is idle, and what was skipped", () => {
    const line = describeBackfill(base({ reason: "Waiting for 2 other jobs in the queue to finish", skipped_count: 3 }));
    expect(line.tone).toBe("wait");
    expect(line.text).toContain("waiting for 2 other jobs");
    expect(line.text).toContain("3 skipped");
    expect(describeBackfill(base({ state: "done", reason: "nothing left to make", remaining: 0 })).text).toContain("nothing left to make");
  });
  it("formats hours like the MAKE SPLATS confirm", () => {
    expect(fmtHours(40)).toBe("40 min");
    expect(fmtHours(120)).toBe("2.0 h");
  });
});

describe("remote control", () => {
  it("reads and writes through the runner proxy", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => { calls.push({ url, init }); return Response.json(base()); }) as unknown as typeof fetch;
    await readBackfill("renderbox", fetchImpl);
    await writeBackfill("renderbox", { enabled: true }, fetchImpl);
    expect(calls[0].url).toBe("/api/dev/runner/api/splat-backfill?bench_runner=renderbox");
    expect(calls[1].url).toBe(calls[0].url);
    expect(calls[1].init?.method).toBe("POST");
    expect((calls[1].init?.headers as Record<string, string>)["x-bench-dev"]).toBe("1");
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ enabled: true });
  });
  it("names an old console that lacks the endpoint, and rejects a foreign answer", async () => {
    const notFound = (async () => Response.json({ detail: "Not Found" }, { status: 404 })) as unknown as typeof fetch;
    await expect(readBackfill(null, notFound)).rejects.toThrow(/does not have passive splatting yet/);
    const foreign = (async () => Response.json({ hello: 1 })) as unknown as typeof fetch;
    await expect(readBackfill(null, foreign)).rejects.toThrow(/not a passive-splatting status/);
    const bad = (async () => Response.json({ error: "boom" }, { status: 500 })) as unknown as typeof fetch;
    await expect(readBackfill(null, bad)).rejects.toThrow("boom");
  });
});
