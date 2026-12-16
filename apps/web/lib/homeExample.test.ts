import { describe, expect, it } from "vitest";
import { pickAnimatedExample, pickSplatExample } from "./homeExample";

const run = (over: Record<string, unknown>) => ({
  id: "r", task: "t", status: "ok", stamp: "20261101-000000", renderFiles: ["hero.png"], hasSplat: false, splatAuto: false,
  heroBlank: false, doneDeclared: true, sceneObjects: 5, video: null, noMotion: null, variant: null, ...over,
}) as Parameters<typeof pickSplatExample>[0][number];

describe("pickSplatExample", () => {
  it("takes the newest finished splat that is ready and not blank", () => {
    const runs = [
      run({ id: "old", hasSplat: true, splatAuto: true, stamp: "20261101-000000" }),
      run({ id: "new", hasSplat: true, splatAuto: true, stamp: "20261120-000000" }),
      run({ id: "blank", hasSplat: true, splatAuto: true, heroBlank: true, stamp: "20261125-000000" }),
      run({ id: "nosplat", stamp: "20261130-000000" }),
      run({ id: "bad", hasSplat: true, splatAuto: false, stamp: "20261130-000000" }),
    ];
    expect(pickSplatExample(runs)?.id).toBe("new");
  });

  it("is null without a candidate", () => {
    expect(pickSplatExample([run({})])).toBeNull();
  });

  it("honours a featured run only while it is eligible", () => {
    const runs = [
      run({ id: "new", hasSplat: true, splatAuto: true, stamp: "20261120-000000" }),
      run({ id: "pick", hasSplat: true, splatAuto: true, stamp: "20261001-000000" }),
      run({ id: "blank", hasSplat: true, splatAuto: true, heroBlank: true }),
    ];
    expect(pickSplatExample(runs, ["pick"])?.id).toBe("pick");
    expect(pickSplatExample(runs, ["blank", "pick"])?.id).toBe("pick");
    expect(pickSplatExample(runs, ["blank"])?.id).toBe("new");
  });
});

describe("pickAnimatedExample", () => {
  const animated = new Set(["native-anim"]);
  it("prefers an animated version over a native animated task, and skips camera-only motion", () => {
    const runs = [
      run({ id: "native", task: "native-anim", video: "animation.webm", stamp: "20261130-000000" }),
      run({ id: "variant", task: "cabin~animate", video: "animation.webm", stamp: "20261110-000000" }),
      run({ id: "camera", task: "x~animate", video: "animation.webm", noMotion: true, stamp: "20261129-000000" }),
    ];
    expect(pickAnimatedExample(runs, animated)?.id).toBe("variant");
    expect(pickAnimatedExample(runs.filter((r) => r.id === "native"), animated)?.id).toBe("native");
  });

  it("needs a video", () => {
    expect(pickAnimatedExample([run({ task: "cabin~animate" })], animated)).toBeNull();
  });
});
