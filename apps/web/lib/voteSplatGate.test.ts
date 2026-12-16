// User intent: pin the three modes of the vote splat gate (all / new / off) so shipping it cannot silently shrink the pool.
import { describe, it, expect } from "vitest";
import { runNeedsSplat, SPLAT_GATE_CUTOFF, SPLAT_GATE_MODE, splatGateSentence } from "./voteSplatGate";
import { pickPair } from "./pairing";
import { pairsOnSharedMedium, votingNeedsVideo, type Deliverable } from "./autoView";
import type { RunSummary } from "./runsData";

const CUT = "2026-11-30T00:00:00Z";
const oldRun = { startedAt: "2026-11-29T23:59:59Z" };
const newRun = { startedAt: "2026-11-30T08:00:00Z" };
const unknownStart = { startedAt: null };

describe("runNeedsSplat", () => {
  it("all: every scene-task run is gated, old or new or of unknown start", () => {
    for (const r of [oldRun, newRun, unknownStart]) expect(runNeedsSplat(r, "scene", "all", CUT)).toBe(true);
  });
  it("new: only scene-task runs started on or after the cutoff; unknown start counts as old", () => {
    expect(runNeedsSplat(newRun, "scene", "new", CUT)).toBe(true);
    expect(runNeedsSplat({ startedAt: CUT }, "scene", "new", CUT)).toBe(true);
    expect(runNeedsSplat(oldRun, "scene", "new", CUT)).toBe(false);
    expect(runNeedsSplat(unknownStart, "scene", "new", CUT)).toBe(false);
    expect(runNeedsSplat({ startedAt: "garbage" }, "scene", "new", CUT)).toBe(false);
  });
  it("off: nothing is gated", () => {
    for (const r of [oldRun, newRun, unknownStart]) expect(runNeedsSplat(r, "scene", "off", CUT)).toBe(false);
  });
  it("glb tasks are never gated, in any mode", () => {
    for (const mode of ["all", "new", "off"] as const) expect(runNeedsSplat(newRun, "glb", mode, CUT)).toBe(false);
  });
  it("animate variants (video) are never gated on a splat, in any mode", () => {
    for (const mode of ["all", "new", "off"] as const) expect(runNeedsSplat(newRun, "video", mode, CUT)).toBe(false);
  });
  it("a task that captures video is never gated on a splat, in any mode (judged on its video)", () => {
    for (const mode of ["all", "new", "off"] as const) expect(runNeedsSplat(newRun, "scene", mode, CUT, true)).toBe(false);
    // the same task without the video flag is still gated: the video decides it, nothing else
    expect(runNeedsSplat(newRun, "scene", "all", CUT, false)).toBe(true);
  });
  it("ships as 'new' from the day it ships", () => {
    expect(SPLAT_GATE_MODE).toBe("new");
    expect(SPLAT_GATE_CUTOFF.startsWith("2026-11-30")).toBe(true);
  });
});

describe("the gate in the vote pool, per mode", () => {
  const mk = (id: string, startedAt: string | null, splat: boolean): RunSummary => ({
    id, task: "scene-t", contestant: id, modelSlug: id, model: null, harness: "raw", mode: "full", round: 1, stamp: id, status: "ok",
    doneDeclared: true, toolCalls: null, turns: null, tokensIn: null, tokensOut: null, costUsd: null, durationS: null, errors: [],
    visionUsed: false, imagesDelivered: null, hasBlend: false, hasGlb: false, hasLighting: false, cameraSource: null, reasoning: null,
    heroBlank: false, sceneObjects: null, renderFiles: ["hero.png"], video: null, videoFps: null, videoFramesRendered: null,
    videoFramesExpected: null, orbitVideo: null, startedAt, hasSplat: splat, splatAuto: splat,
  } as RunSummary);
  // two old runs without splats, two new runs without splats
  const runs = [mk("o1", "2026-11-01T00:00:00Z", false), mk("o2", "2026-11-02T00:00:00Z", false), mk("n1", "2026-11-30T09:00:00Z", false), mk("n2", "2026-11-30T10:00:00Z", false)];
  const pool = (mode: "all" | "new" | "off") => {
    const ids = new Set<string>();
    for (let k = 0; k < 20; k++) {
      let seed = k;
      const p = pickPair(runs, [], () => ((seed = (seed * 7 + 3) % 11) / 11), undefined, { needsSplat: (r) => runNeedsSplat(r, "scene", mode, CUT) });
      if (p) { ids.add(p.a.id); ids.add(p.b.id); }
    }
    return [...ids].sort();
  };
  it("all: runs with no splat are never dealt", () => expect(pool("all")).toEqual([]));
  it("new: old runs stay votable, new splat-less runs are held back", () => expect(pool("new")).toEqual(["o1", "o2"]));
  it("off: everything is dealt", () => expect(pool("off")).toEqual(["n1", "n2", "o1", "o2"]));
});

// What bootstrapPair (lib/voteBooth) builds from a task: the gate predicate and the shared-medium predicate, both from taskOutputs.
describe("video tasks in the vote pool (the booth's predicates, gate mode 'all')", () => {
  const mk = (id: string, task: string, over: Partial<RunSummary> = {}): RunSummary => ({
    id, task, contestant: id, modelSlug: id, model: null, harness: "raw", mode: "full", round: 1, stamp: id, status: "ok",
    doneDeclared: true, toolCalls: null, turns: null, tokensIn: null, tokensOut: null, costUsd: null, durationS: null, errors: [],
    visionUsed: false, imagesDelivered: null, hasBlend: false, hasGlb: false, hasLighting: false, cameraSource: null, reasoning: null,
    heroBlank: false, sceneObjects: null, renderFiles: ["hero.png"], video: null, videoFps: null, videoFramesRendered: null,
    videoFramesExpected: null, orbitVideo: null, startedAt: "2026-12-01T00:00:00Z", hasSplat: false, splatAuto: false, ...over,
  } as unknown as RunSummary);
  const KINDS: Record<string, { deliverable: Deliverable; capturesVideo: boolean }> = {
    "video-t": { deliverable: "scene", capturesVideo: true },
    "variant-t": { deliverable: "video", capturesVideo: false },
    "scene-t": { deliverable: "scene", capturesVideo: false },
    "glb-t": { deliverable: "glb", capturesVideo: false },
  };
  const deal = (runs: RunSummary[]) => pickPair(runs, [], () => 0, undefined, {
    needsSplat: (r) => runNeedsSplat(r, KINDS[r.task].deliverable, "all", CUT, KINDS[r.task].capturesVideo),
    needsVideo: (r) => votingNeedsVideo(KINDS[r.task].deliverable, KINDS[r.task].capturesVideo),
    sceneTask: (r) => pairsOnSharedMedium(KINDS[r.task].deliverable, KINDS[r.task].capturesVideo),
  });
  const VIDEO = { video: "animation.webm" };
  const none = (task: string) => [mk("a", task, VIDEO), mk("b", task, VIDEO)]; // no splat on either run, both with their video

  it("a video task's runs are dealt without any splat", () => {
    const p = deal(none("video-t"));
    expect([p?.a.id, p?.b.id].sort()).toEqual(["a", "b"]);
  });
  it("an animate variant is dealt without a splat too (same decision point)", () => expect(deal(none("variant-t"))).not.toBeNull());
  it("a video task's pair need not share a 3D medium: splat vs GLB vs nothing all pair", () => {
    expect(deal([mk("a", "video-t", { ...VIDEO, splatAuto: true, hasSplat: true }), mk("b", "video-t", { ...VIDEO, hasGlb: true })])).not.toBeNull();
    expect(deal([mk("a", "video-t", { ...VIDEO, splatAuto: true, hasSplat: true }), mk("b", "video-t", VIDEO)])).not.toBeNull();
  });
  it("a video task's run without its video is not dealt, so AUTO never opens video on one side and a splat or 2D on the other", () => {
    // status ok, splat ready, but the video capture failed: eligible for nothing
    expect(deal([mk("a", "video-t", VIDEO), mk("b", "video-t", { splatAuto: true, hasSplat: true })])).toBeNull();
    expect(deal([mk("a", "variant-t", VIDEO), mk("b", "variant-t")])).toBeNull();
    // with a third run that has its video, only the two with videos pair
    const p = deal([mk("a", "video-t", VIDEO), mk("b", "video-t"), mk("c", "video-t", VIDEO)]);
    expect([p?.a.id, p?.b.id].sort()).toEqual(["a", "c"]);
  });
  it("scene and glb tasks are not held to a video, and a glb task that captures video is judged on its GLB", () => {
    expect(votingNeedsVideo("scene")).toBe(false);
    expect(votingNeedsVideo("glb")).toBe(false);
    expect(votingNeedsVideo("glb", true)).toBe(false);
    expect(votingNeedsVideo("scene", true)).toBe(true);
    expect(votingNeedsVideo("video")).toBe(true);
    expect(deal(none("glb-t"))).not.toBeNull();
  });
  it("a scene task without a splat is still held out; with splats on both sides it is dealt", () => {
    expect(deal(none("scene-t"))).toBeNull();
    expect(deal([mk("a", "scene-t", { splatAuto: true }), mk("b", "scene-t", { splatAuto: true })])).not.toBeNull();
  });
  it("a scene task still never pairs splat against GLB", () => {
    expect(deal([mk("a", "scene-t", { splatAuto: true }), mk("b", "scene-t", { hasGlb: true })])).toBeNull();
  });
  it("a glb task is unchanged: not gated, but still held to one shared medium only when it is a scene task (it is not)", () => {
    expect(deal(none("glb-t"))).not.toBeNull();
  });
  it("a video task's run that is not status ok is still never dealt", () => {
    expect(deal([mk("a", "video-t"), mk("b", "video-t", { status: "model_error" })])).toBeNull();
  });
});

describe("splatGateSentence", () => {
  it("follows the gate mode and cutoff", () => {
    expect(splatGateSentence("new", "2026-11-30T00:00:00Z")).toContain("on or after 2026-11-30");
    expect(splatGateSentence("all")).not.toContain("earlier runs");
    expect(splatGateSentence("off")).toContain("does not need");
  });
});
