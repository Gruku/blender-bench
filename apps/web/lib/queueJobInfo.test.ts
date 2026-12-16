import { describe, expect, it } from "vitest";
import { describeJob } from "./queueJobInfo";
import type { QueueJob } from "./evalWorkspace";

const RUN = "night-market__claude-opus-5.5-think-high__r1__20261116-111732";
const base = { id: "j1", task: "", contestant: "", mode: "full", rep: null, run_id: RUN, error: null, enqueued_iso: "" };

describe("describeJob", () => {
  it("names a splat-bench job's run, settings, stage, progress and elapsed time", () => {
    const job = {
      ...base, status: "running", type: "splat-bench", started_iso: "2026-11-29T10:00:00Z", lane: "blender", class: "maintenance", preemptions: 1,
      params: { variant: "cov-v400-s40k-r768-spp16", planner: "coverage", views: 400, steps: 40000, resolution: 768, samples: 16 },
      progress: { kind: "splat-bench", stage: "views", stages: [{ name: "probes", state: "done" }, { name: "views", state: "running" }], views: { done: 212, total: 400 }, pct: 0.3 },
    } as unknown as QueueJob;
    const info = describeJob(job, Date.parse("2026-11-29T10:12:00Z"));
    expect(info.title).toBe("SPLAT BENCH");
    expect(info.run).toEqual({ id: RUN, task: "night-market", model: "claude-opus-5.5-think-high" });
    expect(info.settings).toEqual(["cov-v400-s40k-r768-spp16", "400 views × 40k steps", "768 px", "16 spp"]);
    expect(info.stage).toBe("views");
    expect(info.detail).toBe("212 / 400 views rendered");
    expect(info.pct).toBe(0.3);
    expect(info.elapsedS).toBe(720);
    expect(info.sharing).toMatch(/a queued eval stops it/);
    expect(info.sharing).toMatch(/Stopped for evals 1 time so far/);
  });
  it("reads a splat job's training step and says when it runs on runner defaults", () => {
    const job = { ...base, status: "running", type: "splat", class: "maintenance", params: {}, progress: { stage: "trained", train: { step: 16000, total: 40000 }, stages: [{ name: "trained", state: "running" }] } } as unknown as QueueJob;
    const info = describeJob(job);
    expect(info.settings).toEqual(["runner defaults (config.toml [splat])"]);
    expect(info.stage).toBe("train");
    expect(info.detail).toBe("step 16k / 40k");
    expect(info.stages).toEqual([{ name: "train", state: "running" }]);
  });
  it("says why a waiting job waits, and that a CPU job runs beside Blender", () => {
    const waiting = describeJob({ ...base, status: "pending", type: "splat", class: "maintenance", blocked_reason: "maintenance yields to queued evals" } as unknown as QueueJob);
    expect(waiting.waiting).toBe("maintenance yields to queued evals");
    expect(waiting.elapsedS).toBeNull();
    const cpu = describeJob({ ...base, status: "running", type: "optimize-glb", lane: "cpu", class: "post" } as unknown as QueueJob);
    expect(cpu.title).toBe("OPTIMIZE GLB");
    expect(cpu.sharing).toMatch(/beside the Blender job/);
  });
});
