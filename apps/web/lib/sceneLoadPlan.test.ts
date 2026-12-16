import { describe, expect, it } from "vitest";
import { sceneLoadPlan, withBlindAdvert, withSceneKeys } from "./sceneLoadPlan";

const W = "aaaaaaaaaaaaaaaa";
const X = "bbbbbbbbbbbbbbbb";

describe("sceneLoadPlan", () => {
  it("is just the raw GLB when no companions are advertised", () => {
    expect(sceneLoadPlan("/api/scene/r1")).toEqual([{ stage: "full", kind: "raw", url: "/api/scene/r1" }]);
  });
  it("orders proxy, web, raw and strips keys from the raw url", () => {
    const url = withSceneKeys("/api/scene/r1?source=preview", "preview", { webPreview: W, proxyPreview: X });
    expect(sceneLoadPlan(url).map((s) => [s.kind, s.url])).toEqual([
      ["proxy", `/api/scene/r1?source=preview&variant=proxy&v=${X}`],
      ["web", `/api/scene/r1?source=preview&variant=web&v=${W}`],
      ["raw", "/api/scene/r1?source=preview"],
    ]);
  });
  it("picks the web key matching the source", () => {
    expect(withSceneKeys("/s", "raw", { web: W, webPreview: "c".repeat(16) })).toBe(`/s?w=${W}`);
  });
  it("never gives a view the proxy of the other source's file", () => {
    expect(withSceneKeys("/s", "raw", { proxy: X, proxyPreview: "d".repeat(16) })).toBe(`/s?x=${X}`);
    expect(withSceneKeys("/s", "preview", { proxy: X })).toBe("/s");
  });
  it("ignores malformed keys", () => {
    expect(sceneLoadPlan("/s?w=../x&x=zz")).toHaveLength(1);
  });
  it("keeps unrelated params like repair", () => {
    const url = `/s?repair=1&w=${W}`;
    expect(sceneLoadPlan(url)[0].url).toBe(`/s?repair=1&variant=web&v=${W}`);
  });
  it("blind advert plans proxy, web, raw without any v key", () => {
    const plan = sceneLoadPlan(withBlindAdvert("/api/vote-scene/t?source=preview"));
    expect(plan.map((s) => s.url)).toEqual([
      "/api/vote-scene/t?source=preview&variant=proxy",
      "/api/vote-scene/t?source=preview&variant=web",
      "/api/vote-scene/t?source=preview",
    ]);
  });
});
