import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachDeliverables, countTaskKinds, splatBadge, splatBucket, splatMakeState, summarizeSplats, taskOutputLabels, type SplatMakeState, type SplatRunRow as ShareRow } from "./splatReleaseShared";
import {
  attachSplatJobs,
  detectSplatStages,
  loadManifest,
  loadSplatRuns,
  loadWorkstreams,
  jobPreviewUrl,
  reachedStage,
  summarizeJobProgress,
  summarizeRuns,
  attachControl,
  heroStatsBlank,
  isProcessable,
  pickProcessIds,
  processState,
  type SplatControlEntry,
} from "./splatRelease";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "splat-release-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(id: string, metrics: object, files: Record<string, string> = {}) {
  const dir = path.join(root, "runs", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "metrics.json"), JSON.stringify(metrics));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

describe("splat stages", () => {
  it("detects stages from files and the highest contiguous stage", () => {
    const dir = run("a", { status: "ok" }, { "splat/views.json": "{}", "splat/train.json": "{}" });
    const { stages } = detectSplatStages(dir);
    expect(stages).toEqual({ views: true, trained: true, lod: false, published: false });
    expect(reachedStage(stages)).toBe("trained");
  });

  it("does not skip over a missing stage", () => {
    const dir = run("a", { status: "ok" }, { "splat/lod/lod-meta.json": "{}" });
    expect(reachedStage(detectSplatStages(dir).stages)).toBeNull();
  });

  it("reads published_at and error from status.json", () => {
    const dir = run("a", { status: "ok" }, { "splat/status.json": JSON.stringify({ published_at: "2026-11-24", error: "boom" }) });
    const result = detectSplatStages(dir);
    expect(result.stages.published).toBe(true);
    expect(result.error).toBe("boom");
  });
});

describe("loadSplatRuns", () => {
  it("lists only finished ok runs and skips archive folders", () => {
    run("ok1", { status: "ok", task: "t", slug: "s" }, { "scene.glb": "x", "splat/lod/lod-meta.json": "{}", "splat/lod/a.sog": "1234" });
    run("bad", { status: "model_error" });
    run("_archive", { status: "ok" });
    const rows = loadSplatRuns(path.join(root, "runs"));
    expect(rows.map((r) => r.id)).toEqual(["ok1"]);
    expect(rows[0]).toMatchObject({ task: "t", slug: "s", hasScene: true });
    expect(rows[0].lodBytes).toBe(2 + 4);
  });

  it("returns an empty list when runs/ is missing", () => {
    expect(loadSplatRuns(path.join(root, "nope"))).toEqual([]);
  });
});

describe("attachSplatJobs + summarizeRuns", () => {
  it("keeps the most active splat job per run and counts states", () => {
    run("r1", { status: "ok" });
    run("r2", { status: "ok" });
    run("r3", { status: "ok" });
    const rows = loadSplatRuns(path.join(root, "runs"));
    const jobs = [
      { id: "j1", type: "splat", run_id: "r1", status: "failed" },
      { id: "j2", type: "splat", run_id: "r1", status: "running" },
      { id: "j3", type: "splat", run_id: "r2", status: "pending" },
      { id: "j4", type: "optimize-glb", run_id: "r3", status: "running" },
    ];
    const merged = attachSplatJobs(rows, jobs, "renderbox");
    expect(merged.find((r) => r.id === "r1")?.job).toMatchObject({ id: "j2", state: "running", runner: "renderbox" });
    expect(merged.find((r) => r.id === "r3")?.job).toBeUndefined();
    expect(summarizeRuns(merged)).toMatchObject({ eligible: 3, running: 1, pending: 1, failed: 0 });
  });

  it("tolerates a non-array jobs payload", () => {
    run("r1", { status: "ok" });
    const rows = loadSplatRuns(path.join(root, "runs"));
    expect(attachSplatJobs(rows, { error: "x" })).toEqual(rows);
  });
});

describe("live job progress", () => {
  const stages = (running: string) =>
    ["views", "sky", "trained", "lod"].map((name) => ({
      name,
      label: { views: "VIEWS", sky: "SKY", trained: "TRAIN", lod: "LOD" }[name],
      state: name === running ? "running" : ["views", "sky", "trained", "lod"].indexOf(name) < ["views", "sky", "trained", "lod"].indexOf(running) ? "done" : "pending",
    }));
  const viewsProgress = {
    schema: 1, state: "running", stages: stages("views"), views: { done: 120, total: 222 },
    train: {}, pct: 0.21, eta_s: 300, elapsed_s: 1260, stale: false,
    preview: { kind: "view", label: "latest view view_0119.png", stamp: "1700" },
  };

  it("summarizes the views stage with chips, bar, ETA and preview stamp", () => {
    const p = summarizeJobProgress(viewsProgress)!;
    expect(p.stage).toBe("rendering views");
    expect(p.chips.map((c) => `${c.label}:${c.state}`)).toEqual(["VIEWS:running", "SKY:pending", "TRAIN:pending", "LOD:pending"]);
    expect(p.fraction).toBeCloseTo(120 / 222);
    expect(p.barText).toBe("views 120 / 222");
    expect(p.detail).toContain("~5 min left in this stage");
    expect(p.detail).toContain("21% overall");
    expect(p.previewStamp).toBe("1700");
  });

  it("summarizes training with step, loss and splat count, marking an estimated step", () => {
    const p = summarizeJobProgress({
      ...viewsProgress, stages: stages("trained"),
      train: { step: 4200, total: 15000, loss: 0.0409, splats: 415002, exact: false },
    })!;
    expect(p.stage).toBe("training");
    expect(p.barText).toBe("step 4,200 / 15,000 (est.)");
    expect(p.fraction).toBeCloseTo(0.28);
    expect(p.detail).toContain("loss 0.0409");
    expect(p.detail).toContain("415,002 splats");
    expect(summarizeJobProgress({ ...viewsProgress, stages: stages("trained"), train: { step: 4200, total: 15000, exact: true } })!.barText)
      .toBe("step 4,200 / 15,000");
  });

  it("has no bar for lod, no preview when none, and survives junk", () => {
    const lod = summarizeJobProgress({ ...viewsProgress, stages: stages("lod"), preview: null })!;
    expect(lod).toMatchObject({ stage: "compressing (LOD)", fraction: null, previewStamp: null });
    expect(summarizeJobProgress(null)).toBeUndefined();
    expect(summarizeJobProgress("x")).toBeUndefined();
    expect(summarizeJobProgress({ stages: "no", pct: "high" })).toMatchObject({ chips: [], overall: null });
  });

  it("attaches progress and the runner id only to running splat jobs, and builds the proxied preview URL", () => {
    run("r1", { status: "ok" });
    run("r2", { status: "ok" });
    const rows = loadSplatRuns(path.join(root, "runs"));
    const jobs = [
      { id: "j2", type: "splat", run_id: "r1", status: "running", progress: viewsProgress },
      { id: "j3", type: "splat", run_id: "r2", status: "pending", progress: viewsProgress },
    ];
    const merged = attachSplatJobs(rows, jobs, "Renderbox-PC", "renderbox-hub");
    const running = merged.find((r) => r.id === "r1")!.job!;
    expect(running).toMatchObject({ runner: "Renderbox-PC", runnerId: "renderbox-hub" });
    expect(running.progress?.stage).toBe("rendering views");
    expect(merged.find((r) => r.id === "r2")!.job!.progress).toBeUndefined();
    expect(jobPreviewUrl(running)).toBe("/api/dev/runner/api/jobs/j2/preview?bench_runner=renderbox-hub&v=1700");
    expect(jobPreviewUrl({ ...running, progress: undefined })).toBeNull();
    expect(jobPreviewUrl({ id: "j9", progress: running.progress })).toBe("/api/dev/runner/api/jobs/j9/preview?v=1700");
  });
});

describe("manifest + workstreams", () => {
  it("drops malformed checklist entries", () => {
    fs.mkdirSync(path.join(root, "data"));
    fs.writeFileSync(
      path.join(root, "data", "splat-release.json"),
      JSON.stringify({
        workstreams: ["t-1", 7],
        checks: [
          { id: "a", group: "pages", label: "A", status: "done" },
          { id: "b", group: "nope", label: "B", status: "done" },
          { id: "c", group: "data", label: "C", status: "weird" },
        ],
      }),
    );
    const manifest = loadManifest(root);
    expect(manifest.workstreams).toEqual(["t-1"]);
    expect(manifest.checks.map((c) => c.id)).toEqual(["a"]);
  });

  it("reads task front matter and flags missing tasks", () => {
    fs.mkdirSync(path.join(root, ".taskmaster", "tasks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".taskmaster", "tasks", "t-1.md"), "---\ntitle: Hello\nstatus: todo\ngate_state: x\n---\nbody");
    expect(loadWorkstreams(root, ["t-1", "t-2"])).toEqual([
      { id: "t-1", title: "Hello", status: "todo", gate: "x" },
      { id: "t-2", title: "t-2", status: "missing", gate: "" },
    ]);
  });
});

describe("PROCESS selection and state", () => {
  const entry = (run_id: string, state: SplatControlEntry["state"], detail?: string): SplatControlEntry => ({ run_id, runner_id: "arch", state, detail, updated_at: "t" });
  function rows() {
    run("p1", { status: "ok" }, { "scene.blend": "b" });
    run("p2", { status: "ok" }, { "scene.blend": "b", "splat/views.json": "{}" });
    run("p3", { status: "ok" }, { "scene.glb": "g" }); // no scene.blend: cannot be seeded
    run("p4", { status: "ok" }, { "scene.blend": "b", "splat/lod/lod-meta.json": "{}", "splat/views.json": "{}", "splat/train.json": "{}" });
    run("p5", { status: "ok" }, { "scene.blend": "b" });
    return loadSplatRuns(path.join(root, "runs"));
  }

  it("filtered scope takes every processable row, next scope only untouched ones, both capped", () => {
    const all = attachSplatJobs(rows(), [{ id: "j", type: "splat", run_id: "p5", status: "running" }]);
    expect(all.map((r) => [r.id, isProcessable(r)])).toEqual([["p1", true], ["p2", true], ["p3", false], ["p4", false], ["p5", false]]);
    expect(pickProcessIds(all, "filtered", 50)).toEqual(["p1", "p2"]);
    expect(pickProcessIds(all, "next", 50)).toEqual(["p1"]); // p2 has already started
    expect(pickProcessIds(all, "filtered", 1)).toEqual(["p1"]);
    expect(pickProcessIds(all, "filtered", 999)).toHaveLength(2); // never above the per-click cap
  });

  it("rows being seeded are not offered again; failed ones are (retry) but are not 'not started'", () => {
    const withControl = attachControl(rows(), [entry("p1", "seeding"), entry("p2", "waiting"), entry("p5", "failed", "boom")]);
    expect(pickProcessIds(withControl, "filtered", 50)).toEqual(["p5"]);
    expect(pickProcessIds(withControl, "next", 50)).toEqual([]);
  });

  it("shows one state per run: seeding, then the runner job, then the control's own outcome", () => {
    const base = rows();
    const [p1, p2, , , p5] = attachControl(base, [entry("p1", "seeding"), entry("p2", "queued"), entry("p5", "failed", "seed needs LAN")]);
    expect(processState(p1)).toMatchObject({ state: "seeding" });
    expect(processState(p2)).toEqual({ state: "queued", detail: undefined });
    expect(processState(p5)).toEqual({ state: "failed", detail: "seed needs LAN" });
    const running = attachSplatJobs([p2], [{ id: "j", type: "splat", run_id: "p2", status: "running" }])[0];
    expect(processState(running)?.state).toBe("running"); // the runner's job outranks the stale 'queued' entry
    expect(processState(base[0])).toBeNull();
  });

  it("the newest job per run wins; only an active job overrides it", () => {
    run("n1", { status: "ok" });
    run("n2", { status: "ok" });
    run("n3", { status: "ok" });
    const jobs = [ // newest first, as GET /api/jobs lists them
      { id: "a-new-done", type: "splat", run_id: "n1", status: "ok" },
      { id: "a-old-failed", type: "splat", run_id: "n1", status: "error", error: "old" },
      { id: "b-new-failed", type: "splat", run_id: "n2", status: "error", error: "new" },
      { id: "b-old-done", type: "splat", run_id: "n2", status: "ok" },
      { id: "c-new-done", type: "splat", run_id: "n3", status: "ok" },
      { id: "c-old-running", type: "splat", run_id: "n3", status: "running" },
    ];
    const byId = Object.fromEntries(attachSplatJobs(loadSplatRuns(path.join(root, "runs")), jobs).map((r) => [r.id, r.job]));
    expect(byId.n1).toMatchObject({ id: "a-new-done", state: "done" }); // an old failure does not beat a newer success
    expect(byId.n2).toMatchObject({ id: "b-new-failed", state: "failed", detail: "new" });
    expect(byId.n3).toMatchObject({ id: "c-old-running", state: "running" }); // active still overrides
  });

  it("status.json stage blank is BLANK (skipped), not not-started; stage failed shows its error", () => {
    run("k1", { status: "ok" }, { "scene.blend": "b", "splat/status.json": JSON.stringify({ stage: "blank", reason: "hero render is blank" }) });
    run("k2", { status: "ok" }, { "scene.blend": "b", "splat/status.json": JSON.stringify({ stage: "failed", error: "brush crashed" }) });
    run("k3", { status: "ok" }, { "scene.blend": "b", "splat/status.json": JSON.stringify({ stage: "failed" }) });
    run("k4", { status: "ok" }, { "scene.blend": "b", "splat/status.json": JSON.stringify({ stage: "pending" }) });
    const [k1, k2, k3, k4] = loadSplatRuns(path.join(root, "runs"));
    expect(k1.statusStage).toBe("blank");
    expect(processState(k1)).toEqual({ state: "blank", detail: "blank hero render, skipped" });
    expect(isProcessable(k1)).toBe(false);
    expect(pickProcessIds([k1, k2, k3, k4], "next", 50)).toEqual([k4.id]); // blank and failed are not 'next not started'
    expect(processState(k2)).toEqual({ state: "failed", detail: "brush crashed" });
    expect(processState(k3)).toEqual({ state: "failed", detail: "splat job failed" });
    expect(summarizeRuns([k1, k2, k3, k4])).toMatchObject({ blank: 1, failed: 2 });
  });

  it("heroStatsBlank mirrors the harness thresholds", () => {
    expect(heroStatsBlank({ stddev: 0, min: 0, max: 0 })).toBe(true);
    expect(heroStatsBlank({ stddev: 0.0099, min: 0.5, max: 0.519 })).toBe(true);
    expect(heroStatsBlank({ stddev: 0.01, min: 0, max: 0 })).toBe(false);
    expect(heroStatsBlank({ stddev: 0.005, min: 0, max: 0.02 })).toBe(false);
    expect(heroStatsBlank(null)).toBe(false);
    expect(heroStatsBlank({ stddev: 0 })).toBe(false);
  });

  it("counts seeding and control failures in the totals", () => {
    const t = summarizeRuns(attachControl(rows(), [entry("p1", "seeding"), entry("p2", "failed", "x")]));
    expect(t).toMatchObject({ seeding: 1, failed: 1 });
  });
});


describe("MAKE SPLAT eligibility (splatMakeState) and GLB tasks", () => {
  const row = (over: Partial<ShareRow> = {}): ShareRow => ({
    id: "r1", task: "t", slug: "m", stages: { views: false, trained: false, lod: false, published: false }, reached: null,
    hasScene: true, hasBlend: true, lodBytes: null, deliverable: "scene", ...over,
  });
  it("offers a splat for an ok scene-task run with none, and says why not otherwise", () => {
    expect(splatMakeState({ status: "ok" }, row())).toEqual({ kind: "eligible" });
    expect(splatMakeState({ status: "error" }, row())).toMatchObject({ kind: "blocked", reason: expect.stringContaining("status-ok") });
    expect(splatMakeState({ status: "ok" }, undefined)).toMatchObject({ kind: "blocked", reason: expect.stringContaining("SYNC NOW") });
    // 2026-11-30: a GLB task gets a splat too (an extra view beside its GLB), pinned to harness outputs.outputs_for.
    expect(splatMakeState({ status: "ok" }, row({ deliverable: "glb" }))).toEqual({ kind: "eligible" });
    expect(splatMakeState({ status: "ok" }, row({ deliverable: null }))).toMatchObject({ kind: "blocked" });
    expect(splatMakeState({ status: "ok" }, row({ statusStage: "blank" }))).toMatchObject({ kind: "blocked", reason: expect.stringContaining("blank") });
    expect(splatMakeState({ status: "ok" }, row({ stages: { views: true, trained: true, lod: true, published: false } }))).toEqual({ kind: "has-splat" });
    expect(splatMakeState({ status: "ok" }, row({ statusStage: "failed" }))).toEqual({ kind: "eligible", note: "the last splat job failed" });
  });
  it("shows a run being sent from this PC, and why a send failed", () => {
    const control = { run_id: "r1", runner_id: "hub", updated_at: "2026-12-04T00:00:00Z" };
    expect(splatMakeState({ status: "ok" }, row({ control: { ...control, state: "seeding", bytes_done: 1, bytes_total: 4 } }))).toEqual({ kind: "queued", detail: "being sent to a runner · 25%" });
    expect(splatMakeState({ status: "ok" }, row({ control: { ...control, state: "failed", detail: "seed needs LAN" } }))).toEqual({ kind: "eligible", note: "sending it to a runner failed: seed needs LAN" });
  });
  it("reports a queued or running splat job instead of offering a second one", () => {
    const pending = { id: "j1", state: "pending" as const, runner: "Renderbox" };
    expect(splatMakeState({ status: "ok" }, row({ job: pending }))).toEqual({ kind: "queued", job: pending });
    const running = { id: "j2", state: "running" as const, runner: "Renderbox" };
    expect(splatMakeState({ status: "ok" }, row({ job: running }))).toEqual({ kind: "running", job: running });
    // Done on the runner but not synced here yet: no second job.
    expect(splatMakeState({ status: "ok" }, row({ job: { id: "j3", state: "done", runner: "Renderbox" } }))).toEqual({ kind: "has-splat", note: "made on Renderbox, syncing to this PC" });
  });
  it("names each row's deliverable once per task, and PROCESS covers GLB tasks too", () => {
    const lookups: string[] = [];
    const rows = attachDeliverables([row({ id: "a", task: "ship" }), row({ id: "b", task: "ship" }), row({ id: "c", task: "gone" })],
      (task) => { lookups.push(task); return task === "ship" ? "glb" : null; });
    expect(rows.map((r) => r.deliverable)).toEqual(["glb", "glb", null]);
    expect(lookups).toEqual(["ship", "gone"]);
    expect(isProcessable(rows[0])).toBe(true);
    expect(isProcessable(row())).toBe(true);
  });
});

describe("Results tab splat indicators", () => {
  const states: SplatMakeState[] = [
    { kind: "has-splat" }, { kind: "eligible" }, { kind: "blocked", reason: "blank hero render: nothing to splat" },
    { kind: "blocked", reason: "checking splat state…" }, { kind: "blocked", reason: "not on this PC yet: SYNC NOW, then try again" }, { kind: "blocked", reason: "task file not found on this PC" },
    { kind: "queued", detail: "x" }, { kind: "running", job: { id: "j", state: "running" } as never },
  ];
  it("buckets each state and labels the badge", () => {
    expect(states.map(splatBucket)).toEqual(["ready", "missing", "missing", "unknown", "unknown", "unknown", "pending", "pending"]);
    expect(splatBadge(states[0]).label).toBe("SPLAT");
    expect(splatBadge(states[1]).label).toBe("NO SPLAT");
    expect(splatBadge(states[2])).toMatchObject({ label: "NO SPLAT", title: expect.stringContaining("blank hero render") });
    expect(splatBadge(states[4])).toMatchObject({ label: "SPLAT ?", title: expect.stringContaining("not on this PC yet") });
    expect(splatBadge(states[6]).label).toBe("SPLAT QUEUED");
    expect(splatBadge(states[7]).label).toBe("SPLAT RUNNING");
  });
  it("summarises", () => {
    expect(summarizeSplats(states)).toEqual({ ready: 1, missing: 2, pending: 2, unknown: 3 });
  });
  it("labels task outputs from the deliverable and animation", () => {
    expect(taskOutputLabels("scene", false)).toMatchObject({ outputs: ["SPLAT"], kind: "3D scene → splat" });
    expect(taskOutputLabels("scene", false).title).toContain("Voting waits for the splat");
    expect(taskOutputLabels("glb", true)).toMatchObject({ outputs: ["SPLAT", "GLB", "VIDEO"], kind: "3D asset (GLB) + splat" });
    expect(taskOutputLabels("glb", true).title).toContain("never gates voting");
    expect(taskOutputLabels("scene", true)).toMatchObject({ outputs: ["SPLAT", "VIDEO"], kind: "animation → video (+ splat)" });
    expect(taskOutputLabels("scene", true).title).toContain("Judged on its video");
    expect(taskOutputLabels("scene", true).title).not.toContain("Voting waits");
    expect(taskOutputLabels(null, true).outputs).toEqual([]);
  });
  it("counts distinct tasks per kind", () => {
    expect(countTaskKinds(new Map([["a", "scene"], ["b", "glb"], ["c", "glb"], ["d", null]]))).toEqual({ scene: 1, glb: 2, video: 0, unknown: 1, glbTasks: ["b", "c"] });
    expect(countTaskKinds(new Map([["a~animate", "video"], ["b", "scene"]]))).toMatchObject({ scene: 1, video: 1, unknown: 0 });
  });
});
