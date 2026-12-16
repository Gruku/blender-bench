// User intent: prove the PROCESS control seeds then queues each run once, in order, reports per-run
// state and failures, never double-queues, and refuses runs it cannot process.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SeedRefusedError, type SeedProgress } from "./runSeed";
import type { SyncRunner } from "./runSync";
import { queueSplatJob, SplatController, SplatSubmitError, type ControllerDeps } from "./splatControl";

const R1 = "task-a__raw-x__r1__20260101-000000";
const R2 = "task-a__raw-x__r2__20260101-000100";
const R3 = "task-a__raw-x__r3__20260101-000200";
const runner: SyncRunner = { id: "arch", name: "Renderbox", connection: { url: "https://hub.example/hub/r/arch", token: "op", source: "saved" } };

const OK = '{"status":"ok"}';
let runsDir = "";
beforeEach(() => {
  runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-splatctl-"));
  for (const id of [R1, R2]) {
    fs.mkdirSync(path.join(runsDir, id), { recursive: true });
    fs.writeFileSync(path.join(runsDir, id, "metrics.json"), OK);
    fs.writeFileSync(path.join(runsDir, id, "scene.blend"), "b");
  }
});
afterEach(() => fs.rmSync(runsDir, { recursive: true, force: true }));

function controller(over: Partial<ControllerDeps> = {}) {
  const log: string[] = [];
  const deps: ControllerDeps = {
    runsDir: () => runsDir,
    loadRunner: (id) => (id === "arch" ? runner : null),
    seed: vi.fn(async (_r, id, onProgress: (p: SeedProgress) => void) => {
      log.push(`seed ${id}`);
      onProgress({ run_id: id, phase: "uploading", file: "scene.blend", bytes_done: 1, bytes_total: 2 });
      return { run_id: id, status: "seeded" as const, uploaded: ["scene.blend"], skipped: [], bytes_sent: 1 };
    }),
    queueSplat: vi.fn(async (_r, id) => {
      log.push(`queue ${id}`);
      return { id: `job-${id.slice(-3)}`, deduped: false };
    }),
    now: () => Date.parse("2026-11-23T12:00:00Z"),
    ...over,
  };
  return { ctl: new SplatController(deps), deps, log };
}

describe("SplatController.submit", () => {
  it("seeds then queues each run, one at a time, and ends in queued with the job id", async () => {
    const { ctl, log } = controller();
    const result = ctl.submit("arch", [R1, R2]);
    expect(result).toEqual({ accepted: [R1, R2], already: [], rejected: [] });
    expect(ctl.status().active).toBe(true);
    expect(ctl.status().entries.map((e) => e.state)).toEqual(["seeding", "waiting"]); // serial: the second waits its turn
    await ctl.idle();
    expect(log).toEqual([`seed ${R1}`, `queue ${R1}`, `seed ${R2}`, `queue ${R2}`]);
    const status = ctl.status();
    expect(status.active).toBe(false);
    expect(status.entries).toMatchObject([
      { run_id: R1, runner_id: "arch", state: "queued", job_id: "job-000" },
      { run_id: R2, state: "queued", job_id: "job-100" },
    ]);
  });

  it("shows seeding progress while a run uploads", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { ctl } = controller({
      seed: async (_r, id, onProgress) => {
        onProgress({ run_id: id, phase: "uploading", file: "scene.blend", bytes_done: 50, bytes_total: 200 });
        await gate;
        return { run_id: id, status: "seeded", uploaded: [], skipped: [], bytes_sent: 0 };
      },
    });
    ctl.submit("arch", [R1]);
    await vi.waitFor(() => expect(ctl.status().entries[0]).toMatchObject({ state: "seeding", file: "scene.blend", bytes_done: 50, bytes_total: 200 }));
    release();
    await ctl.idle();
    expect(ctl.status().entries[0].state).toBe("queued");
    expect(ctl.status().entries[0].bytes_done).toBeUndefined();
  });

  it("clicking twice does not add a run that is already waiting or seeding", async () => {
    const { ctl, deps } = controller();
    ctl.submit("arch", [R1, R2]);
    const again = ctl.submit("arch", [R1, R2]);
    expect(again).toEqual({ accepted: [], already: [R1, R2], rejected: [] });
    await ctl.idle();
    expect(deps.seed).toHaveBeenCalledTimes(2);
    expect(deps.queueSplat).toHaveBeenCalledTimes(2);
  });

  it("a failed seed is recorded per run and the next run still goes", async () => {
    const { ctl } = controller({
      seed: async (_r, id) => {
        if (id === R1) throw new SeedRefusedError("seed needs LAN: LAN unreachable from this PC");
        log2.push(id);
        return { run_id: id, status: "seeded", uploaded: [], skipped: [], bytes_sent: 0 };
      },
    });
    const log2: string[] = [];
    ctl.submit("arch", [R1, R2]);
    await ctl.idle();
    expect(ctl.status().entries).toMatchObject([
      { run_id: R1, state: "failed", detail: "seed needs LAN: LAN unreachable from this PC" },
      { run_id: R2, state: "queued" },
    ]);
    expect(log2).toEqual([R2]);
  });

  it("a runner that refuses the job (missing capability) fails that run with its reason", async () => {
    const { ctl } = controller({ queueSplat: async () => { throw new Error("runner refused the splat job (409): runner cannot run splat: missing brush"); } });
    ctl.submit("arch", [R1]);
    await ctl.idle();
    expect(ctl.status().entries[0]).toMatchObject({ state: "failed", detail: expect.stringContaining("missing brush") });
  });

  it("retrying a failed run starts it again", async () => {
    let fail = true;
    const { ctl } = controller({ seed: async (_r, id) => { if (fail) throw new Error("boom"); return { run_id: id, status: "seeded", uploaded: [], skipped: [], bytes_sent: 0 }; } });
    ctl.submit("arch", [R1]);
    await ctl.idle();
    expect(ctl.status().entries[0].state).toBe("failed");
    fail = false;
    expect(ctl.submit("arch", [R1]).accepted).toEqual([R1]);
    await ctl.idle();
    expect(ctl.status().entries[0].state).toBe("queued");
    expect(ctl.status().entries[0].detail).toBeUndefined();
  });

  it("rejects runs it cannot process, with the reason, and processes the rest", async () => {
    fs.rmSync(path.join(runsDir, R2, "scene.blend"));
    fs.mkdirSync(path.join(runsDir, R3, "splat", "lod"), { recursive: true });
    fs.writeFileSync(path.join(runsDir, R3, "metrics.json"), OK);
    fs.writeFileSync(path.join(runsDir, R3, "scene.blend"), "b");
    fs.writeFileSync(path.join(runsDir, R3, "splat", "lod", "lod-meta.json"), "{}");
    const { ctl } = controller();
    const result = ctl.submit("arch", [R1, R2, R3, "../evil", "nope__nope__missing"]);
    expect(result.accepted).toEqual([R1]);
    expect(result.rejected).toEqual([
      { run_id: R2, reason: expect.stringContaining("no scene.blend") },
      { run_id: R3, reason: "already has a compressed splat" },
      { run_id: "../evil", reason: "not a run id" },
      { run_id: "nope__nope__missing", reason: "not a finished run here" },
    ]);
    await ctl.idle();
  });

  it("refuses runs whose status is not ok and runs whose hero render is blank, with the reason", async () => {
    const mk = (id: string, metrics: object, capture?: object) => {
      const dir = path.join(runsDir, id);
      fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
      fs.writeFileSync(path.join(dir, "metrics.json"), JSON.stringify(metrics));
      fs.writeFileSync(path.join(dir, "scene.blend"), "b");
      if (capture) fs.writeFileSync(path.join(dir, "renders", "capture_result.json"), JSON.stringify(capture));
    };
    const ERR = "t__m__r8__x", FLAG = "t__m__r9__x", STATS = "t__m__r10__x", EDGE = "t__m__r11__x", FINE = "t__m__r12__x", NOCAP = "t__m__r13__x";
    mk(ERR, { status: "model_error" });
    mk(FLAG, { status: "ok", capture: { hero_blank: true } });
    mk(STATS, { status: "ok" }, { hero_stats: { stddev: 0.0, min: 0.0, max: 0.0 } });
    mk(EDGE, { status: "ok" }, { hero_stats: { stddev: 0.02, min: 0.0, max: 0.5 } }); // varied: not blank
    mk(FINE, { status: "ok", capture: { hero_blank: false } }, { hero_stats: { stddev: 0.2, min: 0, max: 1 } });
    mk(NOCAP, { status: "ok" }); // no sidecar: unknown is not blank (same as the runner)
    const { ctl } = controller();
    const result = ctl.submit("arch", [ERR, FLAG, STATS, EDGE, FINE, NOCAP]);
    expect(result.rejected).toEqual([
      { run_id: ERR, reason: "run status is model_error, not ok" },
      { run_id: FLAG, reason: "blank hero render (nothing to splat)" },
      { run_id: STATS, reason: "blank hero render (nothing to splat)" },
    ]);
    expect(result.accepted).toEqual([EDGE, FINE, NOCAP]);
    await ctl.idle();
  });

  it("refuses an unknown runner, an empty choice and more than 50 runs per click", () => {
    const { ctl } = controller();
    expect(() => ctl.submit("ghost", [R1])).toThrow(SplatSubmitError);
    expect(() => ctl.submit("arch", [])).toThrow(/no runs chosen/);
    const many = Array.from({ length: 51 }, (_, i) => `t__m__r${i}__x`);
    expect(() => ctl.submit("arch", many)).toThrow(/at most 50/);
    expect(ctl.status().entries).toEqual([]);
  });
});

describe("queueSplatJob", () => {
  const reply = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("posts a splat job for one run with origin splat-tracker, through the hub URL with the token", async () => {
    const fetchImpl = reply({ jobs: [{ id: "j7" }], deduped: false });
    expect(await queueSplatJob(runner, R1, fetchImpl)).toEqual({ id: "j7", deduped: false });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://hub.example/hub/r/arch/api/jobs");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ type: "splat", subject: { runs: [R1] }, origin: "splat-tracker" });
    expect((init.headers as Record<string, string>)["x-blender-bench-token"]).toBe("op");
  });

  it("reports the console's dedupe and its refusal reasons", async () => {
    expect(await queueSplatJob(runner, R1, reply({ jobs: [{ id: "j7" }], deduped: true }))).toEqual({ id: "j7", deduped: true });
    await expect(queueSplatJob(runner, R1, reply({ error: "runner cannot run splat: missing x" }, 409))).rejects.toThrow(/409.*missing x/);
    await expect(queueSplatJob(runner, R1, reply({ jobs: [] }))).rejects.toThrow(/without a job id/);
  });
});
