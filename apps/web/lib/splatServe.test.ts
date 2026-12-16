// User intent: pin the views.json projection the splat routes serve, so the new scene-context fields reach the viewer
// and nothing else (no .blend path, no camera set) does.
import { describe, expect, it } from "vitest";
import { projectSplatViews } from "./splatServe";

describe("projectSplatViews", () => {
  it("passes scene_center, scene_radius, scene_bounds and subject.method; drops everything else", () => {
    const out = projectSplatViews({
      blend: "C:/secret/model.blend", views: [{}], radius: 4, center: [0, 0, 0],
      scene_center: [1, 2, 3], scene_radius: 30, scene_bounds: [[0, 0, 0], [1, 1, 1]],
      subject: { method: "importance-v1", hit_frac: 0.9 },
    });
    expect(out).toEqual({
      radius: 4, center: [0, 0, 0], scene_center: [1, 2, 3], scene_radius: 30,
      scene_bounds: [[0, 0, 0], [1, 1, 1]], subject: { method: "importance-v1" },
    });
  });
  it("legacy files project without the new keys; junk is dropped", () => {
    expect(projectSplatViews({ radius: 4 })).toEqual({ radius: 4 });
    expect(projectSplatViews({ scene_radius: -1, scene_center: [1, "x", 3], subject: { method: 3 } })).toEqual({});
  });
});
