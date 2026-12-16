import { describe, expect, it } from "vitest";
import { failureText, fmtGb, fmtMs, headline, installNote, isActive, jobBody, prereqsNote, resultLines, type ProbeInfo, type ProbeSummary } from "./splat4dProbe";

const pass: ProbeSummary = {
  verdict: "pass", reasons: [], ms_per_step: 212.5, ms_per_step_source: "ftgs-bench", vram_peak_mb: 5222, vram_total_mb: 8188,
  psnr_test: 24.34, psnr_blank: 11.2, psnr_margin_db: 3, projected_30k_steps_h: 1.77,
};
const info = (over: Partial<ProbeInfo> = {}): ProbeInfo => ({ run_id: "r1", eligible: true, ...over });

describe("splat4dProbe", () => {
  it("queues one probe per run with the runner's defaults", () => {
    expect(jobBody("r1")).toEqual({ type: "splat-4d-probe", subject: { runs: ["r1"] }, params: {}, origin: "probe-4d" });
    expect(jobBody("r1", true).params).toEqual({ force: true }); // running it again must not answer "up to date"
  });
  it("formats the figures", () => {
    expect(fmtMs(212.5)).toBe("213");
    expect(fmtMs(42.26)).toBe("42.3");
    expect(fmtMs(null)).toBeNull();
    expect(fmtGb(5120)).toBe("5.0");
    expect(fmtGb(undefined)).toBeNull();
  });
  it("shows nothing before a probe was ever queued", () => {
    expect(headline(null)).toBeNull();
    expect(headline(info())).toBeNull();
  });
  it("shows a queued and a running probe, with the stage and where it is", () => {
    expect(headline(info({ job: { id: "j1", status: "pending", position: 2, blocked_reason: "maintenance yields to queued evals" } })))
      .toEqual({ tone: "notice", text: "PROBE QUEUED (position 2) - maintenance yields to queued evals" });
    expect(headline(info({ job: { id: "j1", status: "running", progress: { stage: "train", pct: 0.512 } } })))
      .toEqual({ tone: "notice", text: "PROBE RUNNING: train 51%" });
    expect(isActive({ id: "j", status: "running" })).toBe(true);
    expect(isActive({ id: "j", status: "done" })).toBe(false);
    expect(isActive(null)).toBe(false);
  });
  it("puts the verdict and its numbers on one line", () => {
    expect(headline(info({ summary: pass }))).toEqual({ tone: "good", text: "4D PROBE PASS - 213 ms/step · 5.1 GB VRAM · PSNR 24.3 dB" });
    const failed: ProbeSummary = { verdict: "fail", reasons: ["env: gsplat-build"], failure: { stage: "env", kind: "gsplat-build", error: "boom" } };
    expect(headline(info({ summary: failed }))).toEqual({ tone: "bad", text: "4D PROBE FAIL - env: gsplat-build" });
    expect(headline(info({ summary: { verdict: "fail", reasons: ["test PSNR 12.0 dB is not 3 dB above the blank image's 11.2 dB"] } }))?.text)
      .toBe("4D PROBE FAIL - test PSNR 12.0 dB is not 3 dB above the blank image's 11.2 dB");
    expect(headline(info({ summary: { verdict: "no-motion" } }))?.tone).toBe("muted");
  });
  it("reports a job that failed before it could judge anything", () => {
    const h = headline(info({ job: { id: "j", status: "error" }, status: { stage: "failed", failed_stage: "install", error: "install: winget exit 1" } }));
    expect(h).toEqual({ tone: "bad", text: "PROBE JOB FAILED at install: install: winget exit 1" });
  });
  it("lists the numbers the pass rule reads", () => {
    expect(resultLines(pass)).toEqual([
      "213 ms per step",
      "peak VRAM 5.1 GB of 8.0 GB",
      "test PSNR 24.3 dB; a blank image scores 11.2 dB, the rule wants +3 dB",
      "30k steps would take about 1.8 h at this probe's size (the real run is bigger)",
    ]);
    const lines = resultLines({ verdict: "fail", reasons: ["no peak-VRAM sample"], ms_per_step: 90, ms_per_step_source: "train-wall" });
    expect(lines[0]).toContain("the training time");
    expect(lines).toContain("peak VRAM: unknown");
    expect(lines).toContain("FAIL: no peak-VRAM sample");
  });
  it("cuts a long compiler error", () => {
    const error = Array.from({ length: 30 }, (_, i) => "error C" + (2000 + i)).join("\n");
    const text = failureText({ verdict: "fail", failure: { stage: "env", kind: "gsplat-build", error } }, 5);
    expect(text?.split("\n")).toHaveLength(6);
    expect(text).toContain("25 more lines");
    expect(failureText({ verdict: "pass" })).toBeNull();
  });
  it("says plainly when the probe could not start because an administrator has to set the runner up", () => {
    const blocked: ProbeSummary = { verdict: "blocked", reasons: ["The 4D trainer needs a one-time administrator install on this runner; missing: CUDA toolkit"] };
    expect(headline(info({ summary: blocked }))).toEqual({ tone: "bad", text: "4D PROBE BLOCKED - needs a one-time administrator setup on the runner" });
    expect(resultLines(blocked)).toEqual(["The probe did not run: The 4D trainer needs a one-time administrator install on this runner; missing: CUDA toolkit"]);
  });
  it("names the one-time administrator command before anything is queued", () => {
    const prereqs = { ok: false, missing: ["CUDA toolkit 12.8 or newer (nvcc)"], command: 'powershell -File "install-ftgs-prereqs.ps1"' };
    const note = prereqsNote(info({ prereqs, prereqs_note: { download_gb: "6-10", disk_gb: 12, minutes: "25-50", installs: "x" } }));
    expect(note?.command).toBe(prereqs.command);
    expect(note?.text).toContain("CUDA toolkit 12.8 or newer (nvcc)");
    expect(note?.text).toContain("about 6-10 GB to download, 12 GB of disk, 25-50 min");
    expect(note?.text).toContain("never installs these by itself");
    expect(prereqsNote(info({ prereqs: { ...prereqs, ok: true, missing: [] } }))).toBeNull();
    expect(prereqsNote(info())).toBeNull();
  });
  it("says what the first run installs, only when the tool is missing", () => {
    const note = { download_gb: "10-12", disk_gb: 20, minutes: "30-60", installs: "CUDA toolkit 12.8, MSVC build tools" };
    expect(installNote(info({ tool: { status: "missing" }, tool_note: note }))).toContain("about 10-12 GB to download, 20 GB of disk, 30-60 min");
    expect(installNote(info({ tool: { status: "missing" } }))).toContain("several GB");
    expect(installNote(info({ tool: { status: "ok" }, tool_note: note }))).toBeNull();
    expect(installNote(info())).toBeNull();
  });
});
