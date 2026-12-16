import { describe, it, expect } from "vitest";
import { buildVotePair } from "./voteSlots";
import { pickPair } from "./pairing";
import type { RunSummary } from "./runsData";

function run(id: string, task: string, contestant: string): RunSummary {
  return {
    id,
    task,
    contestant,
    modelSlug: contestant,
    model: null,
    harness: "raw",
    mode: "full",
    round: 1,
    stamp: id,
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
    hasBlend: false,
    hasGlb: true,
    hasPreviewGlb: true,
    hasLighting: false,
    cameraSource: "model",
    reasoning: null,
    renderFiles: ["hero.png", "turn_001.png"],
    video: null,
    videoFps: null,
    videoFramesRendered: null,
    videoFramesExpected: null,
    orbitVideo: null,
  };
}

describe("buildVotePair (blind)", () => {
  it("omits repair presentation and private operator details", () => {
    const repaired = run("private-model-run", "task", "private-model");
    repaired.repair = { at: "today", changes: ["private-model code fixed in private-folder"] };
    const pair = pickPair([repaired, run("other-run", "task", "other-model")], [], () => 0)!;
    const data = buildVotePair(pair);
    expect(data.a).not.toHaveProperty("warning");
    expect(data.b).not.toHaveProperty("warning");
    expect(JSON.stringify(data)).not.toContain("private");
  });
  it("scene urls carry nothing derived from run content or identity", () => {
    const keys = { web: "a".repeat(16), webPreview: "b".repeat(16), proxy: "c".repeat(16) };
    const r1 = { ...run("r1", "task", "m1"), sceneKeys: keys };
    const r2 = { ...run("r2", "task", "m2"), sceneKeys: { web: "d".repeat(16), webPreview: "e".repeat(16), proxy: "f".repeat(16) } };
    const data = buildVotePair(pickPair([r1, r2], [], () => 0)!);
    const strip = (u: string | null | undefined) => (u ?? "").replace(/\/api\/vote-scene\/[0-9a-f-]+/, "/api/vote-scene/TOKEN");
    for (const slot of [data.a, data.b]) {
      expect(strip(slot.glbSrc)).toBe("/api/vote-scene/TOKEN?w=1&x=1");
      expect(strip(slot.previewGlbSrc)).toBe("/api/vote-scene/TOKEN?source=preview&w=1&x=1");
    }
    expect(JSON.stringify(data)).not.toMatch(/[a-f]{16}/);
  });
  it("a glb task is judged on the RAW export: neither side offers or opens on the legacy bake", () => {
    const glbTask = { id: "task", title: "T", category: "", difficulty: 1, capture: "image", prompt: "p", brief: "open", declaredDeliverable: "glb" as const };
    const data = buildVotePair(pickPair([run("r1", "task", "m1"), run("r2", "task", "m2")], [], () => 0)!, "p", glbTask);
    for (const slot of [data.a, data.b]) {
      expect(slot.glbSrc).toContain("/api/vote-scene/");
      expect(slot.previewGlbSrc).toBeNull();
      expect(slot.preferredSource).toBe("raw");
    }
  });
  it("pairing and slots do not depend on a preview GLB existing", () => {
    const withBake = run("r1", "task", "m1");
    const noBake = { ...run("r2", "task", "m2"), hasPreviewGlb: false };
    const pair = pickPair([withBake, noBake], [], () => 0);
    expect(pair).not.toBeNull();
    const glbTask = { id: "task", title: "T", category: "", difficulty: 1, capture: "image", prompt: "p", brief: "open", declaredDeliverable: "glb" as const };
    const data = buildVotePair(pair!, "p", glbTask);
    expect([data.a.previewGlbSrc, data.b.previewGlbSrc]).toEqual([null, null]);
    expect([data.a.glbSrc, data.b.glbSrc].every((s) => !!s)).toBe(true);
  });
  it("a legacy scene run keeps the bake as its fallback only while it has no splat", () => {
    const sceneTask = { id: "task", title: "T", category: "", difficulty: 1, capture: "image", prompt: "p", brief: "open" };
    const noSplat = buildVotePair(pickPair([run("r1", "task", "m1"), run("r2", "task", "m2")], [], () => 0)!, "p", sceneTask);
    expect([noSplat.a.preferredSource, noSplat.b.preferredSource]).toEqual(["baked", "baked"]);
    const withSplat = buildVotePair(pickPair([{ ...run("r1", "task", "m1"), hasSplat: true }, { ...run("r2", "task", "m2"), hasSplat: true }], [], () => 0)!, "p", sceneTask);
    expect([withSplat.a.preferredSource, withSplat.b.preferredSource]).toEqual(["raw", "raw"]);
  });
  it("threads task reference urls and kind tags, identical pre-reveal", () => {
    const pair = pickPair([run("r1", "task", "m1"), run("r2", "task", "m2")], [], () => 0)!;
    const task = { id: "task", title: "T", category: "", difficulty: 1, capture: "image", prompt: "p", brief: "open", references: ["_assets/task/ref.png", "_assets/task/x.blend"] };
    const data = buildVotePair(pair, "p", task);
    expect(data.references).toEqual(["/api/task-asset/task/_assets/task/ref.png"]);
    expect(data.kinds?.map((k) => k.id)).toEqual(["reference", "open"]);
    expect(buildVotePair(pair).references).toEqual([]);
  });
  it("emits tokenized slot props that contain no run id or model slug", () => {
    const runs = [
      run("cabin-pond__anthropic-claude-sonnet-5__raw__r1__20260101-000000", "cabin-pond", "claude-sonnet-5/raw"),
      run("cabin-pond__openai-gpt-5.6-luna__raw__r1__20260101-000100", "cabin-pond", "gpt-5.6-luna/raw"),
    ];
    const pair = pickPair(runs, [], () => 0);
    expect(pair).not.toBeNull();

    const data = buildVotePair(pair!);
    const json = JSON.stringify(data);

    // No de-blinding substrings anywhere in the serialized props.
    for (const leak of ["anthropic", "openai", "claude-sonnet-5", "gpt-5.6-luna", "__raw__", "/api/renders/", "/api/scene/"]) {
      expect(json.includes(leak)).toBe(false);
    }
    // Tokens present and used for both windows.
    expect(typeof data.a.token).toBe("string");
    expect(data.a.token.length).toBeGreaterThan(10);
    expect(data.a.glbSrc).toContain(`/api/vote-scene/${data.a.token}`);
    expect(data.a.previewGlbSrc).toBe(`/api/vote-scene/${data.a.token}?source=preview&w=1&x=1`);
    expect(data.a.renderUrl).toContain(`/api/vote-asset/${data.a.token}/`);
  });

  it("threads a task prompt through the pair (default empty), never a run id", () => {
    const runs = [
      run("cabin-pond__anthropic-claude-sonnet-5__raw__r1__20260101-000000", "cabin-pond", "claude-sonnet-5/raw"),
      run("cabin-pond__openai-gpt-5.6-luna__raw__r1__20260101-000100", "cabin-pond", "gpt-5.6-luna/raw"),
    ];
    const pair = pickPair(runs, [], () => 0)!;
    expect(buildVotePair(pair).prompt).toBe("");
    const withPrompt = buildVotePair(pair, "Build a lantern-lit cabin by a pond.");
    expect(withPrompt.prompt).toBe("Build a lantern-lit cabin by a pond.");
    for (const leak of ["anthropic", "openai", "claude-sonnet-5", "gpt-5.6-luna", "__raw__"]) {
      expect(JSON.stringify(withPrompt).includes(leak)).toBe(false);
    }
  });

  it("routes an animation run's video through a token asset url (no run id leak)", () => {
    const anim = (id: string, task: string, contestant: string) => ({
      ...run(id, task, contestant),
      video: "animation.webm",
    });
    const runs = [
      anim("spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000000", "spin-cube", "claude-sonnet-5/raw"),
      anim("spin-cube__openai-gpt-5.6-luna__raw__r1__20260101-000100", "spin-cube", "gpt-5.6-luna/raw"),
    ];
    const pair = pickPair(runs, [], () => 0);
    const data = buildVotePair(pair!);

    expect(data.a.videoSrc).toBe(`/api/vote-asset/${data.a.token}/animation.webm`);
    expect(JSON.stringify(data).includes("__raw__")).toBe(false);
  });

  it("routes an orbit video through the fixed blind orbit.webm asset url (no run id leak)", () => {
    const withOrbit = (id: string, task: string, contestant: string) => ({
      ...run(id, task, contestant),
      orbitVideo: "orbit.webm",
    });
    const runs = [
      withOrbit("cabin-pond__anthropic-claude-sonnet-5__raw__r1__20260101-000000", "cabin-pond", "claude-sonnet-5/raw"),
      withOrbit("cabin-pond__openai-gpt-5.6-luna__raw__r1__20260101-000100", "cabin-pond", "gpt-5.6-luna/raw"),
    ];
    const pair = pickPair(runs, [], () => 0);
    const data = buildVotePair(pair!);

    // Blind delivery uses the token route with the fixed basename — the run id
    // and contestant slug never appear before reveal.
    expect(data.a.orbitVideoSrc).toBe(`/api/vote-asset/${data.a.token}/orbit.webm`);
    expect(data.b.orbitVideoSrc).toBe(`/api/vote-asset/${data.b.token}/orbit.webm`);
    const json = JSON.stringify(data);
    for (const leak of ["anthropic", "openai", "claude-sonnet-5", "gpt-5.6-luna", "__raw__"]) {
      expect(json.includes(leak)).toBe(false);
    }
  });
});

describe("buildVotePair splat (blind)", () => {
  it("hands the voter a token route, never a run id or slug", () => {
    const a = run("secret-slug-run-a", "task", "secret-slug-a");
    const b = run("secret-slug-run-b", "task", "secret-slug-b");
    a.hasSplat = true;
    const data = buildVotePair(pickPair([a, b], [], () => 0)!);
    const slots = [data.a, data.b];
    const withSplat = slots.filter((s) => s.splatSrc);
    expect(withSplat).toHaveLength(1);
    expect(withSplat[0].splatSrc).toBe(`/api/vote-splat/${withSplat[0].token}`);
    expect(JSON.stringify(data)).not.toMatch(/secret-slug/);
  });
});

describe("buildVotePair prompt versions (blind)", () => {
  it("carries no prompt-version field even when runs recorded different versions", () => {
    const a = { ...run("ra", "goldfish", "m1"), promptVersionRecorded: "v1" };
    const b = { ...run("rb", "goldfish", "m2"), promptVersionRecorded: "v2" };
    const payload = JSON.stringify(buildVotePair(pickPair([a, b], [], () => 0)!, "p"));
    expect(payload).not.toMatch(/prompt_?version|promptNotice|"v[12]"/i);
  });

  it("an animated version's slots carry the source still under its own blind token; a missing source gives null; a normal run gives none", () => {
    const variantRun = (id: string, c: string, source: string) => ({ ...run(id, "arm~animate", c), variant: { kind: "animate", baseTask: "arm", sourceRunId: source, sourceSceneSha256: null, sourceFinishedAt: null, templateVersion: "v1", hint: null } });
    const sources: Record<string, RunSummary> = { "src-1": run("src-1", "arm", "m1") };
    const data = buildVotePair(pickPair([variantRun("v1", "m1", "src-1"), variantRun("v2", "m2", "src-gone")], [], () => 0)!, "p", null, (r) => sources[r.variant!.sourceRunId] ?? null);
    const stills = [data.a.sourceStill, data.b.sourceStill];
    expect(stills.filter((s) => s === null)).toHaveLength(1);
    const found = stills.find((s) => s)!;
    expect(found.url).toMatch(/^\/api\/vote-asset\/[0-9a-f-]+\/hero\.png$/);
    expect(JSON.stringify(data)).not.toContain("src-1");
    const normal = buildVotePair(pickPair([run("n1", "arm", "m1"), run("n2", "arm", "m2")], [], () => 0)!);
    expect("sourceStill" in normal.a).toBe(false);
  });
});

describe("buildVotePair splat URLs", () => {
  const prev = { s: process.env.BENCH_ASSET_SECRET, o: process.env.BENCH_ASSET_ORIGIN };
  const restore = () => {
    for (const [k, v] of [["BENCH_ASSET_SECRET", prev.s], ["BENCH_ASSET_ORIGIN", prev.o]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const splatRun = (id: string, contestant: string) => ({ ...run(id, "task", contestant), hasSplat: true, splatKey: "0123456789abcdef" });

  it("uses per-pair tokens without a secret", () => {
    delete process.env.BENCH_ASSET_SECRET;
    const data = buildVotePair(pickPair([splatRun("run-a", "m1"), splatRun("run-b", "m2")], [], () => 0)!);
    expect(data.a.splatSrc).toBe(`/api/vote-splat/${data.a.token}`);
    restore();
  });

  it("uses a stable secret-keyed id on the asset origin with a secret, carrying no run id, slug or public key", () => {
    process.env.BENCH_ASSET_SECRET = "x".repeat(40);
    process.env.BENCH_ASSET_ORIGIN = "https://cdn.example.com";
    const runs = [splatRun("task__private-model__r1", "private-model"), splatRun("task__other-model__r1", "other-model")];
    const one = buildVotePair(pickPair(runs, [], () => 0)!);
    const two = buildVotePair(pickPair(runs, [], () => 0)!);
    expect(one.a.splatSrc).toMatch(/^https:\/\/cdn\.example\.com\/api\/vote-splat\/b[0-9a-f]{32}$/);
    expect(one.a.splatSrc).toBe(two.a.splatSrc); // cacheable: same splat, same URL
    expect(one.a.splatSrc).not.toBe(one.b.splatSrc);
    expect(one.a.splatSrc).not.toMatch(/private|other|0123456789abcdef/);
    restore();
  });
});
