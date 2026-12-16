// User intent: the 4D splat block's lines must read right for every state (queued, running with ETA, ready with scores,
// failed, no motion) and point at the weakest frames of the video.
import { describe, expect, it } from "vitest";
import { budgetLine, fmtDuration, frameTime, headline4d, jobBody4d, scoreLines, trainLine, videoChoices, worstFrames, type Full4dInfo } from "./splat4d";

const base: Full4dInfo = { run_id: "r1", eligible: true };

describe("splat4d", () => {
  it("queues the splat-4d job, forcing only a re-make", () => {
    expect(jobBody4d("r1")).toEqual({ type: "splat-4d", subject: { runs: ["r1"] }, params: {}, origin: "splat-4d" });
    expect(jobBody4d("r1", true).params).toEqual({ force: true });
  });

  it("formats durations", () => {
    expect(fmtDuration(45)).toBe("1 min");
    expect(fmtDuration(3600 * 2 + 600)).toBe("2 h 10 min");
    expect(fmtDuration(3600)).toBe("1 h");
    expect(fmtDuration(null)).toBeNull();
  });

  it("headlines each state", () => {
    expect(headline4d(null)).toBeNull();
    expect(headline4d(base)).toBeNull();
    expect(headline4d({ ...base, job: { id: "j", status: "pending", position: 2 } })?.text).toBe("4D SPLAT QUEUED (position 2)");
    const running = headline4d({ ...base, job: { id: "j", status: "running", progress: { stage: "train", pct: 0.42, eta_s: 7800 } } });
    expect(running).toEqual({ tone: "notice", text: "4D SPLAT RUNNING: train 42% · about 2 h 10 min left" });
    const ready = headline4d({ ...base, summary: { verdict: "done", psnr: { orbit: 31.24 }, psnr_blank: { orbit: 25.8 } } });
    expect(ready).toEqual({ tone: "good", text: "4D SPLAT READY - held-out orbit 31.2 dB (blank 25.8)" });
    expect(headline4d({ ...base, summary: { verdict: "done", warnings: ["capped"], psnr: {} } })?.tone).toBe("notice");
    expect(headline4d({ ...base, summary: { verdict: "fail", failure: { stage: "train", kind: "oom", error: "x" } } })?.text).toBe("4D SPLAT FAILED - train: oom");
    expect(headline4d({ ...base, summary: { verdict: "no-motion" } })?.tone).toBe("muted");
    expect(headline4d({ ...base, status: { stage: "failed", failed_stage: "render", error: "boom" } })?.text).toBe("4D SPLAT JOB FAILED at render: boom");
  });

  it("states the budget and the scores with their blank baselines", () => {
    const line = budgetLine({ images: 2592, render_h: 0.91, train_h: 2.22, background_h: 0.9, eval_video_export_h: 0.15, total_h: 4.18, train_cap_h: 2.5 }, 72);
    expect(line).toContain("About 4.2 GPU-hours on this runner for 72 frames");
    expect(line).toContain("training up to 2.5 h");
    expect(scoreLines({ verdict: "done", psnr: { orbit: 31.2, hero: 26, heldout: null }, psnr_blank: { orbit: 25.8 } }))
      .toEqual(["held-out orbit: 31.2 dB (an empty frame scores 25.8)", "the run's own camera: 26.0 dB"]);
    expect(trainLine({ verdict: "done", gpu_hours: 4.1, train: { n_gaussians: 512000, iterations: 25000, iteration_reached: 21000, capped: true, train_s: 9000, ms_per_step: 428.6, vram_peak_mb: 3584 } }))
      .toBe("512,000 Gaussians · 21,000 of 25,000 steps (time cap) · 2 h 30 min training · 429 ms/step · 3.5 GB VRAM · 4.1 GPU-h in all");
  });

  it("finds the weakest frames and where they sit in the video", () => {
    const rows = [{ frame: 40, orbit: 31 }, { frame: 41, orbit: 27.5 }, { frame: 42, orbit: null }, { frame: 43, orbit: 29 }];
    expect(worstFrames(rows, "orbit", 2)).toEqual([{ frame: 41, psnr: 27.5 }, { frame: 43, psnr: 29 }]);
    expect(frameTime(41, rows, 24)).toBeCloseTo(1.5 / 24);
    expect(frameTime(99, rows, 24)).toBeNull();
  });

  it("lists the videos the runner holds, orbit first", () => {
    expect(videoChoices({ hero_video: "runs/r1/splat4d/video/hero_compare.mp4", orbit_video: "runs/r1/splat4d/video/orbit_compare.mp4", orbit_poster: "p.png" })
      .map((c) => [c.key, c.label, c.poster])).toEqual([["orbit", "HELD-OUT ORBIT", "p.png"], ["hero", "RUN CAMERA", null]]);
    expect(videoChoices(undefined)).toEqual([]);
  });
});
