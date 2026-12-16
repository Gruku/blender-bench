// User intent: pin the inspector's data shaping (Z-up to Y-up cameras, per-component stats, bench projection, path safety).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { componentStats, contactPath, loadInspectorData, lookupFraction, shapeBench, shapeCameras, shapePlan, shapeSuite } from "./splatInspect";

const mw = (x: number, y: number, z: number) => [
  [1, 0, 0, x],
  [0, 1, 0, y],
  [0, 0, 1, z],
  [0, 0, 0, 1],
];

const views = {
  center: [1, 2, 3],
  radius: 4,
  plan: { importance_covered: 0.8, lookup_frac: 0.2, context_frac: 0.1, outside_frac: 0.02 },
  views: [
    { name: "a", kind: "hero", matrix_world: mw(1, 2, 3), hfov_deg: 50, pitch_deg: 0 },
    { name: "b", kind: "orbit", component: "orbit", matrix_world: mw(0, 0, 0), hfov_deg: 40, pitch_deg: 30 },
    { name: "c", kind: "orbit", matrix_world: mw(0, 0, 0), pitch_deg: -10 },
    { name: "d", kind: "context", matrix_world: mw(0, 0, 0), pitch_deg: 40 },
    { name: "bad", kind: "orbit" },
  ],
};

describe("splat inspector shaping", () => {
  it("maps Blender Z-up to Y-up and skips unusable views", () => {
    const cams = shapeCameras(views);
    expect(cams).toHaveLength(4);
    expect(cams[0].pos).toEqual([1, 3, -2]);
    expect(cams[0].fwd[1]).toBeCloseTo(-1); // identity rotation looks down Blender -Z = glTF -Y
    expect(cams[0].fwd[2]).toBeCloseTo(0);
  });
  it("counts and pitch stats per component", () => {
    const stats = componentStats(shapeCameras(views));
    const orbit = stats.find((s) => s.component === "orbit")!;
    expect(orbit.count).toBe(2);
    expect(orbit.pitch_min).toBe(-10);
    expect(orbit.pitch_max).toBe(30);
    expect(orbit.pitch_mean).toBe(10);
  });
  it("look-up fraction ignores context views", () => {
    expect(lookupFraction(shapeCameras(views))).toBeCloseTo(1 / 3);
  });
  it("reads plan stats, accepting outside_frac as outside_reach_frac", () => {
    expect(shapePlan(views)).toEqual({ importance_covered: 0.8, lookup_frac: 0.2, context_frac: 0.1, outside_reach_frac: 0.02 });
    expect(shapePlan({})).toBeNull();
  });
  it("projects bench.json", () => {
    const b = shapeBench("v1", {
      variant: "v1",
      planner: "importance",
      n_train: 200,
      scores: { v_weighted_psnr: 24.5, worst_decile_psnr: 18, per_component: { hero: { n: 3, psnr: 30, ssim: 0.9 } }, heldout_legacy: { gap_db: -0.4 } },
      floaters: { mass_frac: 0.01 },
    }, true)!;
    expect(b.gap_db).toBe(-0.4);
    expect(b.components[0]).toMatchObject({ component: "hero", n: 3, psnr: 30, psnr_min: null });
    expect(b.has_contact).toBe(true);
    expect(b.scores_model).toBeNull();
    expect(b.pruned).toBeNull();
    const p = shapeBench("p", { prune: { pruned: 100, pruned_mass_frac: 0.03, scores_model: "unpruned" }, scores: {} }, false)!;
    expect(p.scores_model).toBe("unpruned");
    expect(p.pruned).toEqual({ count: 100, mass_frac: 0.03 });
    expect(shapeBench("x", null, false)).toBeNull();
  });
  it("shows a variant's own cameras and reads the suite report", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inspect-"));
    fs.mkdirSync(path.join(root, "r1", "splat_bench", "v2"), { recursive: true });
    fs.mkdirSync(path.join(root, "_reports"), { recursive: true });
    fs.writeFileSync(path.join(root, "r1", "splat_bench", "v2", "bench.json"), JSON.stringify({ scores: {} }));
    fs.writeFileSync(path.join(root, "r1", "splat_bench", "v2", "views.json"), JSON.stringify(views));
    fs.writeFileSync(path.join(root, "_reports", "splat_bench_default.json"), JSON.stringify({
      suite: "default", generated_at: "t", runs: ["r1", "r2"],
      variants: {
        baseline: { runs_done: 2, runs_total: 2, scores_model: null, mean: { v_weighted_psnr: 25 }, gpu_minutes_total: { render: 10, train: 20 },
          vs_baseline: { delta_mean: { v_weighted_psnr: 0 } } },
        prune: { runs_done: 1, runs_total: 2, scores_model: "unpruned", mean: { v_weighted_psnr: 25, floater_mass: 0.01 },
          vs_baseline: { delta_mean: { v_weighted_psnr: null }, quality_delta: "not measured: scores are of the unpruned model" } },
      },
    }));
    fs.writeFileSync(path.join(root, "_reports", "notes.json"), "{}");
    const d = loadInspectorData(root, "r1")!;
    expect(d.bench[0].cameras.length).toBe(shapeCameras(views).length);
    expect(d.bench[0].camera_components.length).toBeGreaterThan(0);
    expect(d.bench[0].frame?.center).toEqual([1, 3, -2]);
    expect(d.suites).toHaveLength(1);
    const prune = d.suites[0].variants.find((v) => v.variant === "prune")!;
    expect(prune).toMatchObject({ scores_model: "unpruned", delta_psnr: null, floater_mass: 0.01 });
    expect(prune.quality_delta).toContain("not measured");
    expect(d.suites[0].variants.find((v) => v.variant === "baseline")).toMatchObject({ gpu_minutes: 30, quality_delta: null, runs_done: 2 });
    expect(shapeSuite({})).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });
  it("loads from disk and rejects unsafe ids", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inspect-"));
    fs.mkdirSync(path.join(root, "r1", "splat"), { recursive: true });
    fs.mkdirSync(path.join(root, "r1", "splat_bench", "base"), { recursive: true });
    fs.writeFileSync(path.join(root, "r1", "splat", "views.json"), JSON.stringify(views));
    fs.writeFileSync(path.join(root, "r1", "splat_bench", "base", "bench.json"), JSON.stringify({ scores: {} }));
    fs.writeFileSync(path.join(root, "r1", "splat_bench", "base", "contact.png"), "x");
    const d = loadInspectorData(root, "r1")!;
    expect(d.total).toBe(4);
    expect(d.bench[0]).toMatchObject({ variant: "base", has_contact: true });
    expect(d.frame.center).toEqual([1, 3, -2]);
    expect(loadInspectorData(root, "..")).toBeNull();
    expect(loadInspectorData(root, "nope")).toBeNull();
    expect(contactPath(root, "r1", "base")).toBeTruthy();
    expect(contactPath(root, "r1", "../x")).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
