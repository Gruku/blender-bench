import { describe, it, expect } from "vitest";
import { pickPair } from "./pairing";
import type { RunSummary } from "./runsData";
import type { VoteRecord } from "./votesData";

function run(
  id: string,
  task: string,
  contestant: string,
  hasRender = true,
  mode: "full" | "oneshot" | "3d" = "full",
  status = "ok",
): RunSummary {
  return {
    id,
    task,
    contestant,
    modelSlug: contestant,
    model: null,
    harness: "raw",
    mode,
    round: 1,
    stamp: id,
    status,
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
    hasBlend: false,
    hasGlb: false,
    hasLighting: false,
    cameraSource: null,
    reasoning: null,
    heroBlank: false,
    sceneObjects: null,
    renderFiles: hasRender ? ["hero.png"] : [],
    video: null,
    videoFps: null,
    videoFramesRendered: null,
    videoFramesExpected: null,
    orbitVideo: null,
  };
}

function vote(run_a: string, run_b: string): VoteRecord {
  return {
    ts: "t", task: "t", run_a, run_b, winner: "a", rater: "owner",
    session: "s", presented_order: "ab", is_repeat: false, is_side_swap: false,
  };
}

describe("pickPair", () => {
  it("returns null when no two eligible runs share a task with different contestants", () => {
    const runs = [run("a", "t1", "A"), run("b", "t2", "B")]; // different tasks
    expect(pickPair(runs, [], () => 0)).toBeNull();
  });

  it("skips runs without render files and same-contestant pairs", () => {
    const runs = [
      run("a", "t1", "A"),
      run("b", "t1", "A"), // same contestant
      run("c", "t1", "B", false), // no render
    ];
    expect(pickPair(runs, [], () => 0)).toBeNull();
  });

  it("excludes salvaged runs, whose scene is truncated by failure not ability", () => {
    const runs = [
      run("a", "t1", "A"),
      // Died mid-build on a provider rate limit; its partial scene was captured
      // for inspection, but rating it would measure the outage, not the model.
      run("b", "t1", "B", true, "full", "model_error"),
    ];
    expect(pickPair(runs, [], () => 0)).toBeNull();
  });

  it("excludes refused runs — a model that declined produced no answer to rate", () => {
    const runs = [
      run("a", "t1", "A"),
      // The model declined mid-run; its partial scene is kept for inspection
      // in the console, but it must never be shown to voters.
      run("b", "t1", "B", true, "full", "refused"),
    ];
    expect(pickPair(runs, [], () => 0)).toBeNull();
  });

  it("excludes runs whose metrics are missing or unreadable", () => {
    const runs = [
      run("a", "t1", "A"),
      run("b", "t1", "B", true, "full", "unknown"),
    ];
    expect(pickPair(runs, [], () => 0)).toBeNull();
  });

  it("excludes runs whose hero render is blank — a voter cannot judge them", () => {
    const a = run("a", "t1", "A");
    const b = run("b", "t1", "B");
    // Script died mid-run but status stayed "ok" (e.g. oneshot exec error after
    // scene setup): the capture succeeded, yet the render is a flat color.
    b.heroBlank = true;
    expect(pickPair([a, b], [], () => 0)).toBeNull();
  });

  it("excludes runs whose captured scene contains zero objects", () => {
    const a = run("a", "t1", "A");
    const b = run("b", "t1", "B");
    b.sceneObjects = 0;
    expect(pickPair([a, b], [], () => 0)).toBeNull();
  });

  it("keeps legacy runs with no capture stats eligible (null is not zero)", () => {
    const a = run("a", "t1", "A");
    const b = run("b", "t1", "B");
    a.sceneObjects = null;
    b.sceneObjects = null;
    expect(pickPair([a, b], [], () => 0)).not.toBeNull();
  });

  it("selects an eligible cross-contestant pair", () => {
    const runs = [run("a", "t1", "A"), run("b", "t1", "B")];
    const pair = pickPair(runs, [], () => 0)!;
    expect(pair).not.toBeNull();
    expect(pair.task).toBe("t1");
    expect(new Set([pair.a.id, pair.b.id])).toEqual(new Set(["a", "b"]));
  });

  it("prefers the least-voted pair (coverage)", () => {
    const runs = [
      run("a", "t1", "A"),
      run("b", "t1", "B"),
      run("c", "t1", "C"),
    ];
    // Pair (a,b) already has votes; (a,c) and (b,c) have none.
    const votes = [vote("a", "b"), vote("a", "b")];
    // rng=0 → first least-voted candidate; ensure it is NOT the a/b pair.
    const pair = pickPair(runs, votes, () => 0)!;
    expect(new Set([pair.a.id, pair.b.id])).not.toEqual(new Set(["a", "b"]));
  });

  it("marks a repeat pair and honors the side swap via rng", () => {
    const runs = [run("a", "t1", "A"), run("b", "t1", "B")];
    const votes = [vote("a", "b")];
    // second rng() < 0.5 → swap; use a generator.
    const seq = [0, 0.2];
    let k = 0;
    const pair = pickPair(runs, votes, () => seq[k++])!;
    expect(pair.isRepeat).toBe(true);
    expect(pair.isSideSwap).toBe(true);
    expect(pair.a.id).toBe("b"); // swapped: hi(=b) presented as slot A
  });

  it("does not swap when the second rng draw is >= 0.5", () => {
    const runs = [run("a", "t1", "A"), run("b", "t1", "B")];
    const seq = [0, 0.9];
    let k = 0;
    const pair = pickPair(runs, [], () => seq[k++])!;
    expect(pair.isSideSwap).toBe(false);
    expect(pair.a.id).toBe("a");
  });

  it("restricts candidates to a task filter when given", () => {
    const runs = [
      run("a", "t1", "A"),
      run("b", "t1", "B"),
      run("c", "t2", "A"),
      run("d", "t2", "B"),
    ];
    const pair = pickPair(runs, [], () => 0, "t2")!;
    expect(pair.task).toBe("t2");
    expect(new Set([pair.a.id, pair.b.id])).toEqual(new Set(["c", "d"]));
    // a task with no eligible cross-contestant pair → null
    expect(pickPair(runs, [], () => 0, "nope")).toBeNull();
  });

  it("defaults to within-mode and never pairs runs of different modes", () => {
    const runs = [
      run("a", "t1", "A", true, "full"),
      run("b", "t1", "B", true, "oneshot"),
    ];
    expect(pickPair(runs, [], () => 0)).toBeNull();
  });

  it("pairs same-mode cross-contestant runs by default", () => {
    const runs = [
      run("a", "t1", "A", true, "oneshot"),
      run("b", "t1", "B", true, "oneshot"),
      run("c", "t1", "C", true, "full"),
    ];
    const pair = pickPair(runs, [], () => 0)!;
    expect(new Set([pair.a.id, pair.b.id])).toEqual(new Set(["a", "b"]));
  });

  it("restricts eligibility to an explicitly requested mode", () => {
    const runs = [
      run("a", "t1", "A", true, "full"),
      run("b", "t1", "B", true, "full"),
      run("c", "t1", "C", true, "oneshot"),
      run("d", "t1", "D", true, "oneshot"),
    ];
    const pair = pickPair(runs, [], () => 0, undefined, { mode: "oneshot" })!;
    expect(new Set([pair.a.id, pair.b.id])).toEqual(new Set(["c", "d"]));
  });

  it("crossMode pairs different modes, including the same contestant", () => {
    const runs = [
      run("a", "t1", "A", true, "full"),
      run("b", "t1", "A", true, "oneshot"),
    ];
    const pair = pickPair(runs, [], () => 0, undefined, { crossMode: true })!;
    expect(new Set([pair.a.id, pair.b.id])).toEqual(new Set(["a", "b"]));
    expect(pickPair(runs, [], () => 0)).toBeNull();
  });
});

describe("pickPair — archived exclusion", () => {
  it("never offers an archived run, even if it slips into the active array", () => {
    const a = run("a", "t1", "A");
    const b = run("b", "t1", "B");
    (b as RunSummary & { archived: unknown }).archived = {
      reason: "prompt v2 — superseded by v3",
      at: "2026-07-20T00:00:00Z",
    };
    // a is eligible, b is archived → no valid pair remains.
    expect(pickPair([a, b], [], () => 0)).toBeNull();
  });
});

describe("pickPair task lifecycle", () => {
  it("never deals runs of excluded (archived / calibration) tasks, even with a task filter", () => {
    const runs = [
      run("old1", "wave-grid", "m1"),
      run("old2", "wave-grid", "m2"),
      run("cal1", "smoke-cube", "m1"),
      run("cal2", "smoke-cube", "m2"),
    ];
    const excludeTasks = new Set(["wave-grid", "smoke-cube"]);
    expect(pickPair(runs, [], () => 0, undefined, { excludeTasks })).toBeNull();
    expect(pickPair(runs, [], () => 0, "wave-grid", { excludeTasks })).toBeNull();
    // Active tasks stay dealable alongside excluded ones.
    const live = [...runs, run("n1", "goldfish", "m1"), run("n2", "goldfish", "m2")];
    expect(pickPair(live, [], () => 0, undefined, { excludeTasks })?.task).toBe("goldfish");
  });
});

describe("pickPair across breaking prompt changes", () => {
  const goldfish = (id: string, contestant: string, version: string | null) => ({
    ...run(id, "goldfish", contestant),
    promptVersionRecorded: version,
  });
  const breaking = { goldfish: ["v2"] };

  it("never pairs goldfish v1 with v2, and yields no pair when only cross-epoch pairs exist", () => {
    const runs = [goldfish("a", "A", "v1"), goldfish("b", "B", "v2")];
    expect(pickPair(runs, [], () => 0, undefined, { breaking })).toBeNull();
    // without a judgement the same runs pair (default: nothing changes for unjudged tasks)
    expect(pickPair(runs, [], () => 0)).not.toBeNull();
  });
  it("pairs inside an epoch and never across, over many draws", () => {
    const runs = [
      goldfish("a1", "A", "v1"), goldfish("b1", "B", "v1"),
      goldfish("a2", "A", "v2"), goldfish("b3", "B", "v3"), goldfish("c2", "C", "v2"),
    ];
    for (let i = 0; i < 50; i++) {
      const p = pickPair(runs, [], Math.random, undefined, { breaking })!;
      const ver = (r: RunSummary) => r.promptVersionRecorded;
      expect((ver(p.a) === "v1") === (ver(p.b) === "v1")).toBe(true);
    }
  });
  it("treats a run with no recorded version as epoch 0", () => {
    const runs = [goldfish("a", "A", null), goldfish("b", "B", "v2")];
    expect(pickPair(runs, [], () => 0, undefined, { breaking })).toBeNull();
    expect(pickPair([goldfish("a", "A", null), goldfish("b", "B", "v1")], [], () => 0, undefined, { breaking })).not.toBeNull();
  });
  it("leaves tasks without a judgement untouched", () => {
    const runs = [{ ...run("a", "cube", "A"), promptVersionRecorded: "v1" }, { ...run("b", "cube", "B"), promptVersionRecorded: "v4" }];
    expect(pickPair(runs, [], () => 0, undefined, { breaking })).not.toBeNull();
  });
});

describe("pickPair splat gate (needsSplat)", () => {
  const withSplat = (r: RunSummary, ok: boolean | undefined): RunSummary => ({ ...r, hasSplat: ok !== undefined, splatAuto: ok === true });
  const always = () => true;

  it("deals a gated run only once its splat is done with quality ok", () => {
    const runs = [
      withSplat(run("a", "scene-t", "A"), true),
      withSplat(run("b", "scene-t", "B"), false), // splat finished but not ok quality
      withSplat(run("c", "scene-t", "C"), undefined), // no splat yet
    ];
    expect(pickPair(runs, [], () => 0, undefined, { needsSplat: always })).toBeNull();
    const ok = [...runs.slice(0, 1), withSplat(run("d", "scene-t", "D"), true)];
    const pair = pickPair(ok, [], () => 0, undefined, { needsSplat: always });
    expect([pair?.a.id, pair?.b.id].sort()).toEqual(["a", "d"]);
  });

  it("never gates a run the predicate leaves out (glb tasks, or old runs under the 'new' mode)", () => {
    const runs = [run("a", "glb-t", "A"), run("b", "glb-t", "B")]; // no splat at all
    expect(pickPair(runs, [], () => 0, undefined, { needsSplat: (r) => !r.task.startsWith("glb") })).not.toBeNull();
    const mixed = [run("c", "scene-t", "C"), run("d", "scene-t", "D")];
    expect(pickPair(mixed, [], () => 0, undefined, { needsSplat: (r) => !r.task.startsWith("glb") })).toBeNull();
  });

  it("is off when no predicate is given", () => {
    expect(pickPair([run("a", "t", "A"), run("b", "t", "B")], [], () => 0)).not.toBeNull();
  });
});

describe("pickPair same 3D view (sceneTask)", () => {
  const mk = (id: string, c: string, splat: boolean, glb: boolean): RunSummary => ({ ...run(id, "scene-t", c), splatAuto: splat, hasSplat: splat, hasGlb: glb });
  const scene = (r: RunSummary) => r.task === "scene-t";
  const ids = (p: ReturnType<typeof pickPair>) => [p?.a.id, p?.b.id].sort();

  it("never pairs a splat run with a GLB-only run of a scene task", () => {
    const runs = [mk("old", "A", false, true), mk("new", "B", true, false)];
    expect(pickPair(runs, [], () => 0, undefined, { sceneTask: scene })).toBeNull();
  });

  it("pairs two splat runs even when only one still has its old GLB", () => {
    const runs = [mk("old", "A", true, true), mk("new", "B", true, false)];
    expect(ids(pickPair(runs, [], () => 0, undefined, { sceneTask: scene }))).toEqual(["new", "old"]);
  });

  it("pairs two runs with no splat when they share the GLB fallback, not when one lacks it", () => {
    expect(pickPair([mk("a", "A", false, true), mk("b", "B", false, true)], [], () => 0, undefined, { sceneTask: scene })).not.toBeNull();
    expect(pickPair([mk("a", "A", false, true), mk("b", "B", false, false)], [], () => 0, undefined, { sceneTask: scene })).toBeNull();
  });

  it("leaves unpaired runs undealt without emptying the pool: the others still pair", () => {
    const runs = [mk("o1", "A", false, true), mk("o2", "B", false, true), mk("n1", "C", true, false)];
    for (let i = 0; i < 10; i++) {
      const p = pickPair(runs, [], Math.random, undefined, { sceneTask: scene });
      expect(ids(p)).toEqual(["o1", "o2"]);
    }
  });

  it("does not constrain glb tasks (or when no predicate is given)", () => {
    const runs = [mk("old", "A", false, true), mk("new", "B", true, false)];
    expect(pickPair(runs, [], () => 0, undefined, { sceneTask: () => false })).not.toBeNull();
    expect(pickPair(runs, [], () => 0)).not.toBeNull();
  });

  it("applies in the cross-mode pass too", () => {
    const runs = [{ ...mk("old", "A", false, true), mode: "full" as const }, { ...mk("new", "B", true, false), mode: "oneshot" as const }];
    expect(pickPair(runs, [], () => 0, undefined, { crossMode: true, sceneTask: scene })).toBeNull();
  });
});

describe("pickPair animated versions (<base>~animate)", () => {
  const v = (id: string, contestant: string, over: Partial<RunSummary> = {}): RunSummary => ({ ...run(id, "arm~animate", contestant), video: "animation.webm", ...over });

  it("never deals a run proven to have no motion, and keeps unknown (null / absent) in", () => {
    expect(pickPair([v("a", "A", { noMotion: true }), v("b", "B")], [], () => 0)).toBeNull();
    for (const noMotion of [false, null, undefined]) {
      expect(pickPair([v("a", "A", { noMotion }), v("b", "B", { noMotion })], [], () => 0)).not.toBeNull();
    }
  });

  it("a no-motion run leaves the others pairable", () => {
    const p = pickPair([v("a", "A", { noMotion: true }), v("b", "B"), v("c", "C")], [], () => 0)!;
    expect([p.a.id, p.b.id].sort()).toEqual(["b", "c"]);
  });

  it("blank animations are never dealt either", () => {
    expect(pickPair([v("a", "A", { heroBlank: true }), v("b", "B")], [], () => 0)).toBeNull();
  });

  it("a variant pools only with itself: never with its base task, nor another variant", () => {
    const runs = [run("a", "arm", "A"), v("b", "B"), { ...run("c", "cube~animate", "C"), video: "animation.webm" }];
    expect(pickPair(runs, [], () => 0)).toBeNull();
    expect(pickPair([...runs, v("d", "D")], [], () => 0, "arm~animate")!.task).toBe("arm~animate");
  });

  it("pairs by the variant's own prompt epoch; the base task's breaking versions do not split it", () => {
    const at = (id: string, c: string, ver: string) => v(id, c, { promptVersionRecorded: ver });
    const runs = [at("a", "A", "v1"), at("b", "B", "v2")];
    expect(pickPair(runs, [], () => 0, undefined, { breaking: { arm: ["v2"] } })).not.toBeNull();
    expect(pickPair(runs, [], () => 0, undefined, { breaking: { "arm~animate": ["v2"] } })).toBeNull();
  });

  it("is not gated on a splat when the predicate leaves a video task out", () => {
    const runs = [v("a", "A"), v("b", "B")];
    expect(pickPair(runs, [], () => 0, undefined, { needsSplat: (r) => r.task === "arm" })).not.toBeNull();
  });
});
