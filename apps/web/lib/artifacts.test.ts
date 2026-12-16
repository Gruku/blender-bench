// User intent: prove the pure artifact-URL builders keep the authored-animation
// video and the orbit turntable as two independent URLs, so a run can expose
// both at once and neither collapses into the other.
import { afterEach, describe, it, expect } from "vitest";
import { assetOrigin, keyedSplatUrl, rowSplatFacts, runArtifacts, splatFacts } from "./artifacts";
import type { RunSummary } from "./runsData";

function run(over: Partial<RunSummary>): RunSummary {
  return {
    id: "spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000000",
    task: "spin-cube",
    contestant: "sonnet-5/raw",
    modelSlug: "sonnet-5",
    model: null,
    harness: "raw",
    mode: "3d",
    round: 1,
    stamp: "20260101-000000",
    status: "ok",
    doneDeclared: true,
    toolCalls: null,
    turns: null,
    tokensIn: null,
    tokensOut: null,
    costUsd: null,
    durationS: null,
    errors: [],
    visionUsed: false,
    imagesDelivered: null,
    reasoning: null,
    hasBlend: false,
    hasGlb: false,
    hasLighting: false,
    cameraSource: null,
    renderFiles: ["hero.png"],
    video: null,
    videoFps: null,
    videoFramesRendered: null,
    videoFramesExpected: null,
    orbitVideo: null,
    blenderVersion: null,
    startedAt: null,
    finishedAt: null,
    mcpAddonVersion: null,
    mcpServerVersion: null,
    systemPromptId: null,
    systemPromptVersion: null,
    harnessPromptVersion: null,
    categorySystemPromptId: null,
    categorySystemPromptVersion: null,
    promptVersion: "v1",
    ...over,
  };
}

describe("runArtifacts", () => {
  it("builds a distinct orbitVideoSrc from the render route when orbitVideo is set", () => {
    const a = runArtifacts(run({ orbitVideo: "orbit.webm" }));
    expect(a.orbitVideoSrc).toBe(
      "/api/renders/spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000000/orbit.webm",
    );
    // No authored animation on this run, so that field stays null and separate.
    expect(a.videoSrc).toBeNull();
  });

  it("keeps authored animation and orbit as two separate URLs on one run", () => {
    const a = runArtifacts(run({ video: "animation.webm", orbitVideo: "orbit.webm" }));
    expect(a.videoSrc).toContain("/animation.webm");
    expect(a.orbitVideoSrc).toContain("/orbit.webm");
    expect(a.videoMp4Src).toBeNull();
    expect(a.orbitVideoMp4Src).toBeNull();
    expect(a.videoSrc).not.toBe(a.orbitVideoSrc);
  });

  it("builds the .mp4 twin URLs beside the webm ones when the twins exist, and null when not", () => {
    const a = runArtifacts(run({ video: "animation.webm", orbitVideo: "orbit.webm", videoMp4: "animation.mp4", orbitVideoMp4: null }));
    expect(a.videoMp4Src).toBe("/api/renders/spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000000/animation.mp4");
    expect(a.orbitVideoMp4Src).toBeNull();
  });

  it("opens on RAW: a glb-task run with a bake keeps the bake as a legacy choice, never the default", () => {
    const art = runArtifacts(run({ hasGlb: true, hasPreviewGlb: true }), { deliverable: "glb" });
    expect(art.glbSrc).toContain("/api/scene/");
    expect(art.previewGlbSrc).toContain("source=preview");
    expect(art.preferredSource).toBe("raw");
    expect(runArtifacts(run({ hasGlb: true, hasPreviewGlb: true })).preferredSource).toBe("raw");
  });
  it("a legacy scene run with a bake and no splat still falls back to the bake; with a splat it is RAW", () => {
    const base = run({ hasGlb: true, hasPreviewGlb: true });
    expect(runArtifacts(base, { deliverable: "scene" }).preferredSource).toBe("baked");
    expect(runArtifacts({ ...base, hasSplat: true }, { deliverable: "scene" }).preferredSource).toBe("raw");
  });
  it("yields null orbitVideoSrc for a run with no orbit video", () => {
    expect(runArtifacts(run({})).orbitVideoSrc).toBeNull();
  });
});

describe("rowSplatFacts (Eval Lab detail)", () => {
  const stages = (lod: boolean) => ({ views: lod, trained: lod, lod, published: false });
  it("offers the local splat tree only when the LOD is here, and AUTO only for an ok-quality one", () => {
    expect(rowSplatFacts({ id: "a b", stages: stages(true), autoReady: true })).toEqual({ splatSrc: "/api/splat/a%20b", splatAuto: true });
    expect(rowSplatFacts({ id: "r", stages: stages(true) })).toEqual({ splatSrc: "/api/splat/r", splatAuto: false });
    expect(rowSplatFacts({ id: "r", stages: stages(false), autoReady: true })).toEqual({ splatSrc: null, splatAuto: true });
    expect(rowSplatFacts(undefined)).toEqual({ splatSrc: null, splatAuto: false });
  });
});

describe("keyed splat URLs (CDN)", () => {
  const prev = process.env.BENCH_ASSET_ORIGIN;
  afterEach(() => {
    if (prev === undefined) delete process.env.BENCH_ASSET_ORIGIN;
    else process.env.BENCH_ASSET_ORIGIN = prev;
  });

  it("puts the content key in the path, on the asset origin when one is set", () => {
    delete process.env.BENCH_ASSET_ORIGIN;
    expect(keyedSplatUrl("a b", "0123456789abcdef")).toBe("/api/splat/a%20b/k/0123456789abcdef");
    expect(keyedSplatUrl("r", null)).toBe("/api/splat/r");
    process.env.BENCH_ASSET_ORIGIN = "https://cdn.example.com/";
    expect(keyedSplatUrl("r", "0123456789abcdef")).toBe("https://cdn.example.com/api/splat/r/k/0123456789abcdef");
    // Without a key there is nothing a CDN could cache: stay on the site.
    expect(keyedSplatUrl("r", null)).toBe("/api/splat/r");
    expect(splatFacts("r", true, false, "0123456789abcdef").splatSrc).toBe("https://cdn.example.com/api/splat/r/k/0123456789abcdef");
  });

  it("ignores a malformed origin", () => {
    for (const bad of ["cdn.example.com", "https://cdn.example.com/path", "javascript:alert(1)", " "]) {
      process.env.BENCH_ASSET_ORIGIN = bad;
      expect(assetOrigin(), bad).toBe("");
    }
  });
});
