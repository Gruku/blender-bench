// User intent: pin the AUTO view rules (resolution, persistence, both-sides-ready gate) so a refactor can't
// silently let one blind vote side arrive first or yank the view from a user who is interacting.
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import cases from "./__fixtures__/taskOutputsCases.json";
import { act, renderHook } from "@testing-library/react";
import {
  autoDefaultView, autoGate, autoResolved, autoUsesVideo, offersViewBar, pairViewMode, autoUsesSplat, layoutFor, pairsOnSharedMedium, parseDeliverable, taskDeliverable, taskOutputs, parseViewChoice, clearLegacyStoredView, resolveViewChoice, sceneSettled,
} from "./autoView";
import { useAutoGroup } from "./useAutoGroup";
import { useViewChoice } from "./useViewChoice";

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("mode resolution", () => {
  it("AUTO resolves to the task default view; explicit modes are themselves", () => {
    expect(layoutFor("auto", "2d")).toBe("2d");
    expect(layoutFor("auto", "3d")).toBe("3d");
    expect(layoutFor("both", "2d")).toBe("both");
    expect(layoutFor("3d", "2d")).toBe("3d");
    expect(layoutFor("2d", "3d")).toBe("2d");
  });
  it("the URL's choice beats AUTO, and nothing else is remembered", () => {
    expect(resolveViewChoice("2d")).toBe("2d");
    expect(resolveViewChoice(null)).toBe("auto");
    expect(resolveViewChoice("bogus")).toBe("auto");
    expect(parseViewChoice(" AUTO ")).toBe("auto");
  });
  it("only the FULL scene (or a settled failure to get it) counts as ready", () => {
    expect(sceneSettled("proxy", "ready")).toBe(false);
    expect(sceneSettled("none", "loading")).toBe(false);
    expect(sceneSettled("full", "ready")).toBe(true);
    expect(sceneSettled("full-failed", "ready")).toBe(true);
    expect(sceneSettled("none", "error")).toBe(true);
  });
});

describe("view choice is per subject", () => {
  it("clears an old remembered choice once and never writes one", () => {
    localStorage.setItem("bench:view-mode", "splat");
    const { result, unmount } = renderHook(() => useViewChoice({ syncUrl: true }));
    expect(localStorage.getItem("bench:view-mode")).toBeNull();
    expect(result.current[0]).toBe("auto");
    act(() => result.current[1]("3d"));
    expect(localStorage.getItem("bench:view-mode")).toBeNull();
    unmount();
    expect(() => clearLegacyStoredView()).not.toThrow();
    const get = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => clearLegacyStoredView()).not.toThrow();
    get.mockRestore();
  });
  it("useViewChoice: opens on AUTO, honours ?view=, writes the URL on choice", () => {
    const { result, unmount } = renderHook(() => useViewChoice({ syncUrl: true }));
    expect(result.current[0]).toBe("auto");
    act(() => result.current[1]("3d"));
    expect(result.current[0]).toBe("3d");
    expect(new URLSearchParams(window.location.search).get("view")).toBe("3d");
    unmount();
    // a fresh mount of the same page restores it from the URL; with no ?view= it is AUTO again (nothing is remembered)
    expect(renderHook(() => useViewChoice({ syncUrl: true })).result.current[0]).toBe("3d");
    window.history.replaceState(null, "", "/");
    expect(renderHook(() => useViewChoice({ syncUrl: true })).result.current[0]).toBe("auto");
  });
  it("useViewChoice without syncUrl (vote) never touches the URL", () => {
    window.history.replaceState(null, "", "/?view=2d");
    const { result } = renderHook(() => useViewChoice({ syncUrl: false }));
    expect(result.current[0]).toBe("auto");
    act(() => result.current[1]("both"));
    expect(window.location.search).toBe("?view=2d");
  });
  it("a new subject (resetKey) goes back to AUTO, drops ?view=, and keeps a choice made on the same subject", () => {
    window.history.replaceState(null, "", "/");
    const { result, rerender } = renderHook(({ k }) => useViewChoice({ syncUrl: true, resetKey: k }), { initialProps: { k: "run-a" } });
    act(() => result.current[1]("splat"));
    rerender({ k: "run-a" });
    expect(result.current[0]).toBe("splat");
    rerender({ k: "run-b" });
    expect(result.current[0]).toBe("auto");
    expect(new URLSearchParams(window.location.search).has("view")).toBe(false);
  });
});

describe("AUTO gate", () => {
  it("holds until every slot is ready (vote: neither side arrives first)", () => {
    expect(autoGate([], false)).toBe("hold");
    expect(autoGate([true, false], false)).toBe("hold");
    expect(autoGate([true, true], false)).toBe("release");
    expect(autoGate([true, true], true)).toBe("cancelled");
  });
  it("useAutoGroup: releases only when both slots report ready", () => {
    const { result } = renderHook(() => useAutoGroup(["a", "b"], "pair-1"));
    expect(result.current("a").gate).toBe("hold");
    act(() => result.current("a").onReadyChange(true));
    expect(result.current("b").gate).toBe("hold");
    act(() => result.current("b").onReadyChange(true));
    expect(result.current("a").gate).toBe("release");
    act(() => result.current("b").onReadyChange(false)); // a source toggle restarts a load
    expect(result.current("a").gate).toBe("hold");
  });
  it("useAutoGroup: an interaction cancels the transition for the whole group, even once ready", () => {
    const { result } = renderHook(() => useAutoGroup(["a", "b"], "pair-1"));
    act(() => result.current("a").onInteract());
    act(() => {
      result.current("a").onReadyChange(true);
      result.current("b").onReadyChange(true);
    });
    expect(result.current("a").gate).toBe("cancelled");
    expect(result.current("b").gate).toBe("cancelled");
  });
  it("useAutoGroup: after a cancel, 3D READY is offered once all are ready and revealing releases the group", () => {
    const { result } = renderHook(() => useAutoGroup(["a", "b"], "p"));
    act(() => result.current("a").onInteract());
    act(() => result.current("a").onReadyChange(true));
    expect(result.current("a").canReveal).toBe(false);
    act(() => result.current("b").onReadyChange(true));
    expect(result.current("a").canReveal).toBe(true);
    act(() => result.current("a").onReveal());
    expect(result.current("b").gate).toBe("release");
  });
  it("useAutoGroup: a new pair forgets the previous pair's readiness and cancel", () => {
    const { result, rerender } = renderHook(({ k }) => useAutoGroup(["a", "b"], k), { initialProps: { k: "p1" } });
    act(() => {
      result.current("a").onReadyChange(true);
      result.current("b").onInteract();
    });
    rerender({ k: "p2" });
    expect(result.current("a").gate).toBe("hold");
  });
  it("useAutoGroup: a lineup change keeps the staying pane's readiness and only waits on the newcomer", () => {
    const { result, rerender } = renderHook(({ ids }) => useAutoGroup(ids, "scene"), { initialProps: { ids: ["x", "y"] } });
    act(() => { result.current("x").onReadyChange(true); result.current("y").onReadyChange(true); });
    expect(result.current("x").gate).toBe("release");
    rerender({ ids: ["y", "z"] }); // x left, z joined; y (already full) never reports again
    expect(result.current("y").gate).toBe("hold");
    act(() => result.current("z").onReadyChange(true));
    expect(result.current("y").gate).toBe("release");
    expect(result.current("z").gate).toBe("release");
  });
  it("useAutoGroup: a pane with no GLB or a load error reports ready and does not hold the group", () => {
    const { result } = renderHook(() => useAutoGroup(["a", "b", "c"], "p"));
    act(() => {
      result.current("a").onReadyChange(true); // full
      result.current("b").onReadyChange(true); // no GLB
      result.current("c").onReadyChange(true); // errored (sceneSettled("none","error"))
    });
    expect(result.current("a").gate).toBe("release");
  });
});

describe("AUTO opens the video for tasks with an animation video", () => {
  const vid = { videoSrc: "/v.webm" };
  it("a scene task opens the video only when every slot has one (both blind sides alike)", () => {
    expect(autoUsesVideo([vid])).toBe(true);
    expect(autoUsesVideo([vid, vid])).toBe(true);
    expect(autoUsesVideo([vid, { videoSrc: null }])).toBe(false);
    expect(autoUsesVideo([{}])).toBe(false);
    expect(autoUsesVideo([])).toBe(false);
  });
  it("an animated game-asset task opens on its video, not its 3D scene (revolver reload, user ruling 2026-12-08)", () => {
    expect(autoResolved(autoUsesSplat("glb", [{ splatSrc: "/s", splatAuto: true }]), autoDefaultView("glb", "2d"), true, autoUsesVideo([vid, vid]))).toBe("video");
  });
  it("the AUTO label says VIDEO and beats the splat; without video nothing changes", () => {
    expect(autoResolved(true, "3d", true, true)).toBe("video");
    expect(autoResolved(false, "2d", false, true)).toBe("video");
    expect(autoResolved(true, "3d", true, false)).toBe("splat");
    expect(autoResolved(true, "3d", true)).toBe("splat");
  });
});

describe("AUTO resolves per task deliverable (splat policy)", () => {
  const ready = { splatSrc: "/s", splatAuto: true };
  it("a scene task opens the splat only when every slot has a finished, ok splat", () => {
    expect(autoUsesSplat("scene", [ready])).toBe(true);
    expect(autoUsesSplat("scene", [ready, ready])).toBe(true);
    // Blind pair: one side without a splat means neither side gets it, so no side is marked by its view.
    expect(autoUsesSplat("scene", [ready, { splatSrc: null, splatAuto: false }])).toBe(false);
    // A splat that exists but is not "done"/"ok" is explicit-SPLAT only.
    expect(autoUsesSplat("scene", [ready, { splatSrc: "/s", splatAuto: false }])).toBe(false);
    expect(autoUsesSplat("scene", [{ splatSrc: "/s" }])).toBe(false);
    expect(autoUsesSplat("scene", [])).toBe(false);
  });
  it("a game-ready GLB task never opens the splat under AUTO", () => {
    expect(autoUsesSplat("glb", [ready, ready])).toBe(false);
  });
  it("falls back to the task's default view, then 2D when there is no GLB; the label says which", () => {
    expect(autoResolved(true, "3d", true)).toBe("splat");
    expect(autoResolved(false, "3d", true)).toBe("3d");
    expect(autoResolved(false, "2d", true)).toBe("2d");
    expect(autoResolved(false, "3d", false)).toBe("2d");
  });
  it("a game-ready GLB task opens on 3D whatever its default_view says; every other deliverable keeps the task's view", () => {
    // A glb task that carries default_view 2d (an animation/materials-category one) still opens on the scene it hands in.
    expect(autoDefaultView("glb", "2d")).toBe("3d");
    expect(autoDefaultView("glb", "3d")).toBe("3d");
    expect(autoDefaultView("scene", "2d")).toBe("2d");
    expect(autoDefaultView("video", "2d")).toBe("2d");
    expect(autoResolved(autoUsesSplat("glb", [ready]), autoDefaultView("glb", "2d"), true, autoUsesVideo([{ videoSrc: null }]))).toBe("3d");
    // ...and the same task with no GLB on a slot has nothing to open on but the 2D renders.
    expect(autoResolved(false, autoDefaultView("glb", "2d"), false)).toBe("2d");
    // Scene and video tasks are unchanged: splat, then video, each still win where they applied before.
    expect(autoResolved(autoUsesSplat("scene", [ready]), autoDefaultView("scene", "3d"), true)).toBe("splat");
    expect(autoResolved(false, autoDefaultView("scene", "2d"), true, autoUsesVideo([{ videoSrc: "/v" }]))).toBe("video");
  });
  it("AUTO still never maps to the splat layout by itself; an explicit choice does", () => {
    expect(layoutFor("auto", "3d", true)).toBe("3d");
    expect(layoutFor("splat", "3d", true)).toBe("splat");
  });
  it("parses and defaults the deliverable", () => {
    expect(parseDeliverable("GLB  # game-ready")).toBe("glb");
    expect(parseDeliverable("scene")).toBe("scene");
    expect(parseDeliverable("mesh")).toBeNull();
    expect(parseDeliverable(undefined)).toBeNull();
    expect(taskDeliverable(undefined)).toBe("scene");
    expect(taskDeliverable({})).toBe("scene");
    expect(taskDeliverable({ declaredDeliverable: "glb" })).toBe("glb");
  });
});

describe("taskOutputs", () => {
  it("scene tasks get a splat, no GLB, and gate voting on the splat", () => {
    expect(taskOutputs("scene")).toEqual({ glb: false, splat: true, video: false, splat4d: false, gatesVoteOnSplat: true });
  });
  it("glb tasks get a GLB and a splat but are not gated on the splat", () => {
    expect(taskOutputs("glb")).toEqual({ glb: true, splat: true, video: false, splat4d: false, gatesVoteOnSplat: false });
  });
  it("a task that captures video keeps its splat as an extra view and is never gated on it", () => {
    expect(taskOutputs("scene", true)).toEqual({ glb: false, splat: true, video: true, splat4d: false, gatesVoteOnSplat: false });
    expect(taskOutputs("glb", true)).toEqual({ glb: true, splat: true, video: true, splat4d: false, gatesVoteOnSplat: false });
    expect(taskOutputs("scene")).toEqual(taskOutputs("scene", false)); // default stays a gated scene task
  });
  it("only a static scene task must share one 3D medium across a pair", () => {
    expect(pairsOnSharedMedium("scene")).toBe(true);
    expect(pairsOnSharedMedium("scene", true)).toBe(false);
    expect(pairsOnSharedMedium("glb")).toBe(false);
    expect(pairsOnSharedMedium("video")).toBe(false);
  });
  it("an animate variant outputs video and the 4D hook, no static splat, and is never gated on a splat", () => {
    expect(taskOutputs("video")).toEqual({ glb: false, splat: false, video: true, splat4d: true, gatesVoteOnSplat: false });
    expect(taskDeliverable({ variant: "animate" })).toBe("video");
    expect(taskDeliverable({ variant: "animate", declaredDeliverable: "glb" })).toBe("video");
  });
});

it("taskOutputs matches the cases pinned for the harness (outputs.outputs_for) in taskOutputsCases.json", () => {
  for (const c of cases) expect(taskOutputs(c.deliverable as "scene" | "glb" | "video", "capturesVideo" in c ? c.capturesVideo : false)).toEqual({ glb: c.glb, splat: c.splat, video: c.video, splat4d: c.splat4d, gatesVoteOnSplat: c.gatesVoteOnSplat });
});

describe("pairViewMode / offersViewBar", () => {
  it("a video deliverable is always 2D with no view bar, whatever was stored", () => {
    for (const c of ["auto", "both", "3d", "2d", "splat"] as const) expect(pairViewMode("video", c, true)).toBe("2d");
    expect(offersViewBar("video")).toBe(false);
  });
  it("scene and glb pairs keep the stored choice (a splat nobody has reads as 3D) and the bar", () => {
    expect(pairViewMode("scene", "3d", false)).toBe("3d");
    expect(pairViewMode("glb", "splat", false)).toBe("3d");
    expect(pairViewMode("scene", "splat", true)).toBe("splat");
    expect(offersViewBar("scene")).toBe(true);
    expect(offersViewBar("glb")).toBe(true);
  });
});
