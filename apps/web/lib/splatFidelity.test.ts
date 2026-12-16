import { describe, expect, it } from "vitest";
import { anchorReportLines, rendersLine, attemptLine, estimateLines, fmtLever, fmtMinutes, jobBody, jobParams, planQuery, rerenders, type FidelityEstimate } from "./splatFidelity";

const est = (over: Partial<FidelityEstimate> = {}): FidelityEstimate => ({
  views_total: 666, render_views: 222, reuse_views: 444, new_views: 222, rerender_all: false, rerender_reason: null,
  minutes: { render: 20.7, train: 19, lod: 3.2, total: 42.9 }, known: { render: true, train: true }, disk_gb: 0.78, ...over,
});

describe("splatFidelity", () => {
  it("formats levers and minutes", () => {
    expect(fmtLever("steps", 60000)).toBe("60k");
    expect(fmtLever("resolution", 1536)).toBe("1536 px");
    expect(fmtLever("samples", 64)).toBe("64 spp");
    expect(fmtMinutes(0.4)).toBe("< 1 min");
    expect(fmtMinutes(42.9)).toBe("≈ 43 min");
    expect(fmtMinutes(125)).toBe("≈ 2 h 05 min");
  });
  it("builds the plan query and the job", () => {
    expect(planQuery({ views: 600, steps: 60000 })).toBe("?views=600&steps=60000");
    expect(planQuery({})).toBe("");
    const t = { views: 600, steps: 60000, resolution: 2048, samples: 64 };
    expect(jobBody("r1", t)).toEqual({ type: "splat-upgrade", subject: { runs: ["r1"] }, params: t, origin: "increase-fidelity" });
  });
  it("sends the marked weak views with the job, and nothing extra without them", () => {
    const t = { views: 600, steps: 60000, resolution: 1024, samples: 32 };
    const a = { id: "a1", position: [0, 4, 1.5] as [number, number, number], target: [0, 0, 1] as [number, number, number], fov_deg: 50, note: "back", created_at: "2026-12-01" };
    expect(jobParams(t, [])).toEqual(t);
    expect(jobParams(t)).toEqual(t); // exactly the job it queued before there were anchors
    const withAnchors = jobBody("r1", t, [a]);
    expect(withAnchors.params).toEqual({ ...t, anchors: [{ id: "a1", position: [0, 4, 1.5], target: [0, 0, 1], fov_deg: 50, note: "back" }] });
    expect(JSON.stringify(withAnchors)).not.toContain("created_at");
  });
  it("says how the added views split around the marked ones", () => {
    expect(estimateLines(est()).anchors).toBeNull(); // an older runner, or none marked
    expect(estimateLines(est({ anchors: { anchors: 0, views: 0 } })).anchors).toBeNull();
    expect(estimateLines(est({ anchors: { anchors: 2, views: 88, per_anchor: [44, 44], frac: 0.4 } })).anchors).toBe(
      "88 of the 222 new views go around your 2 marked weak views (44 + 44 cameras), taken before the other shares.");
    expect(estimateLines(est({ anchors: { anchors: 1, views: 10 } })).anchors).toContain("1 marked weak view (a cluster each)");
  });
  it("reports what the last upgrade did for the marked views", () => {
    expect(anchorReportLines({ run_id: "r", eligible: true })).toEqual([]);
    const plan = { run_id: "r", eligible: true, upgrade: { state: "done", anchors: [{ id: "a1", note: "back", views: 9, before_psnr: 24, after_psnr: 27.5, delta_db: 3.5 }] } };
    expect(anchorReportLines(plan)).toEqual(["Weak view 1 · back: 24.0 → 27.5 dB (+3.5) · 9 cameras around it"]);
  });
  it("only resolution and samples changes invalidate renders", () => {
    const base = { views: 400, steps: 40000, resolution: 1024, samples: 32 };
    expect(rerenders("views", 600, base)).toBe(false);
    expect(rerenders("steps", 60000, base)).toBe(false);
    expect(rerenders("resolution", 1024, base)).toBe(false);
    expect(rerenders("resolution", 2048, base)).toBe(true);
    expect(rerenders("samples", 64, base)).toBe(true);
  });
  it("says what renders and how long", () => {
    expect(estimateLines(est()).renders).toBe("Renders 222 new views, reuses 444 finished renders");
    expect(estimateLines(est({ rerender_all: true, render_views: 666, reuse_views: 0 })).renders).toBe("Renders all 666 views");
    expect(estimateLines(est()).time).toBe("render ≈ 21 min · train ≈ 19 min · LOD ≈ 3 min · total ≈ 43 min");
    expect(estimateLines(est({ known: { render: false, train: true } })).time).toContain("no timing recorded");
    expect(estimateLines(est()).error).toBeNull(); // an older runner: no error-driven share
    const withErr = est({ minutes: { render: 20.7, train: 19, lod: 3.2, probe: 4.6, total: 47.5 },
      error: { frac: 0.5, views: 111, probes: 54, gpu_minutes: 0.9, minutes: 4.6 } });
    expect(estimateLines(withErr).time).toBe("scoring ≈ 5 min · render ≈ 21 min · train ≈ 19 min · LOD ≈ 3 min · total ≈ 48 min");
    expect(estimateLines(withErr).error).toBe("111 of the 222 new views go where the finished splat looks worst (scored on 54 quick test renders first); the rest fill coverage gaps.");
    expect(estimateLines(est({ error: { frac: 0.5, views: 111, probes: 0, gpu_minutes: 0, minutes: 0 } })).error).toContain("no test renders");
    expect(estimateLines(est({ error: { frac: 0, views: 0, probes: 0, gpu_minutes: 0, minutes: 0 } })).error).toBeNull();
  });
  it("describes the last attempt", () => {
    expect(attemptLine({ run_id: "r", eligible: true })).toBeNull();
    const failed = attemptLine({ run_id: "r", eligible: true, attempt: { state: "failed", failed_stage: "trained", error: "boom", views: 600, steps: 60000, resolution: 1024, samples: 32 } });
    expect(failed).toContain("FAILED at trained: boom");
    expect(failed).toContain("not touched");
  });
  it("says whether the finished renders are kept and what losing them costs", () => {
    const base = { views: 400, steps: 40000, resolution: 1024, samples: 32, n_rendered: 444, upgraded: false, renders_kept: true };
    const renders = { kept: true, work_dir: true, reason: null, soft_gb: 30, hard_gb: 60, soft_hours: 72, used_gb: 12.34, sets: 22 };
    expect(rendersLine({ run_id: "r", eligible: true, base, renders })?.text).toBe("Renders kept (this runner keeps 12.3 GB of renders; up to 30 GB nothing expires, above it sets unused for 72 h go, never over 60 GB): an upgrade renders only the new views.");
    const dropped = rendersLine({ run_id: "r", eligible: true, base: { ...base, renders_kept: false }, renders: { ...renders, kept: false, reason: "evicted: unused 72 h while over the 30 GB soft limit" }, estimate: est({ base_rerender_minutes: 38.5 }) });
    expect(dropped?.kept).toBe(false);
    expect(dropped?.text).toBe("Renders were dropped for disk space (evicted: unused 72 h while over the 30 GB soft limit): an upgrade re-renders the 400 base views (444 renders with the held-out ones), ≈ 39 min.");
    expect(rendersLine({ run_id: "r", eligible: false })).toBeNull();
  });
});
