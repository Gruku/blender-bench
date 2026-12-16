import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseRunId,
  slugToContestant,
  parseTranscriptLine,
  listRuns,
  listArchivedRuns,
  resolveRunDir,
  getRun,
  readSystemPrompt,
  aggregate,
  newestContestant,
  type RunSummary,
} from "./runsData";
import { normalizeSlug } from "./contestantLabel";

const FIXTURE_DIR = fileURLToPath(new URL("./__fixtures__/runs", import.meta.url));
const FMT_DIR = fileURLToPath(new URL("./__fixtures__/runs-fmt", import.meta.url));
const ORBIT_DIR = fileURLToPath(new URL("./__fixtures__/runs-orbit", import.meta.url));
const ARCHIVE_DIR_FIX = fileURLToPath(new URL("./__fixtures__/runs-archive", import.meta.url));

describe("parseRunId", () => {
  it("parses the classic 5-segment shape (separate harness segment)", () => {
    expect(parseRunId("cabin-pond__anthropic-claude-sonnet-5__raw__r1__20260713-201209")).toEqual({
      task: "cabin-pond",
      modelSlug: "anthropic-claude-sonnet-5",
      harness: "raw",
      round: 1,
      stamp: "20260713-201209",
      classic: true,
    });
  });

  it("parses the flattened 4-segment shape (slug carries the harness)", () => {
    expect(parseRunId("cabin-pond__glm-5.2-raw__r1__20260714-041206")).toEqual({
      task: "cabin-pond",
      modelSlug: "glm-5.2-raw",
      harness: "unknown",
      round: 1,
      stamp: "20260714-041206",
      classic: false,
    });
    expect(parseRunId("cabin-pond__sonnet-5-raw-think-low__r1__20260714-042330")?.modelSlug).toBe(
      "sonnet-5-raw-think-low",
    );
  });

  it("returns null for malformed ids", () => {
    expect(parseRunId("not-a-valid-run-name")).toBeNull();
    expect(parseRunId("a__b__c")).toBeNull(); // too few parts
    expect(parseRunId("t__m__h__x1__20260101-000000")).toBeNull(); // bad round
    expect(parseRunId("t__m__h__r1__2026-01-01")).toBeNull(); // bad stamp
  });
});

describe("slugToContestant", () => {
  it("strips provider + redundant claude- prefix and drops the raw harness", () => {
    // anthropic-claude-sonnet-5 collapses to the yaml short slug `sonnet-5` so the
    // classic-id run shares one leaderboard identity with yaml/metrics sonnet runs.
    expect(slugToContestant("anthropic-claude-sonnet-5", "raw")).toBe("sonnet-5");
    expect(slugToContestant("openai-gpt-5.6-luna", "raw")).toBe("gpt-5.6-luna");
  });

  it("collapses the classic-id sonnet slug onto the yaml/metrics identity", () => {
    expect(slugToContestant("anthropic-claude-sonnet-5", "raw")).toBe(normalizeSlug("sonnet-5/raw"));
  });

  it("puts a non-raw harness first (canonical order)", () => {
    expect(slugToContestant("claude-opus-4.8", "claude-code")).toBe("claude-code/opus-4.8");
  });

  it("keeps an unknown harness in the harness position (not flipped into the model)", () => {
    // Classic run loader-ring__anthropic-claude-fable-5__manual-e2e__r1__… — manual-e2e
    // is not a known family, so claude-fable-5 keeps its prefix (lab + name intact).
    expect(slugToContestant("anthropic-claude-fable-5", "manual-e2e")).toBe("manual-e2e/claude-fable-5");
  });
});

describe("parseTranscriptLine", () => {
  it("skips unparseable and blank lines", () => {
    expect(parseTranscriptLine("not valid json at all }")).toBeNull();
    expect(parseTranscriptLine("   ")).toBeNull();
  });

  it("drops system_prompt events", () => {
    expect(
      parseTranscriptLine('{"ts":"t","type":"system_prompt","text":"long..."}'),
    ).toBeNull();
  });

  it("decodes tool_call arguments into readable blocks (code keeps its line breaks)", () => {
    const ev = parseTranscriptLine('{"ts":"t","type":"tool_call","name":"foo","arguments":{"code":"import bpy\\nx = 1","a":1}}');
    expect(ev).toMatchObject({ type: "tool_call", name: "foo" });
    expect(ev?.blocks?.[0]).toMatchObject({ kind: "code", text: "import bpy\nx = 1" });
    expect(ev?.blocks?.[1]).toMatchObject({ kind: "json" });
  });

  it("keeps long results whole up to the block cap and records what was cut beyond it", () => {
    const long = "x".repeat(600);
    const ev = parseTranscriptLine(`{"ts":"t","type":"tool_result","name":"n","text":"${long}"}`);
    expect(ev?.blocks?.[0].text).toHaveLength(600);
    const huge = "y".repeat(30_000);
    const cut = parseTranscriptLine(`{"ts":"t","type":"tool_result","name":"n","text":"${huge}"}`);
    expect(cut?.blocks?.[0].text).toHaveLength(20_000);
    expect(cut?.blocks?.[0].cut).toBe(10_000);
  });
});

describe("listRuns (fixture fs)", () => {
  const runs = listRuns(FIXTURE_DIR);

  it("returns only valid run dirs, newest-first", () => {
    expect(runs.map((r) => r.stamp)).toEqual([
      "20260101-000300",
      "20260101-000200",
      "20260101-000100",
      "20260101-000000",
    ]);
  });

  it("merges metrics.json fields", () => {
    const a = runs.find((r) => r.stamp === "20260101-000000")!;
    // Classic id anthropic-claude-sonnet-5 + no metrics slug → collapses to sonnet-5.
    expect(a.contestant).toBe("sonnet-5");
    expect(a.status).toBe("ok");
    expect(a.doneDeclared).toBe(true);
    expect(a.costUsd).toBe(0.2);
    expect(a.toolCalls).toBe(10);
    expect(a.hasBlend).toBe(true);
    expect(a.hasGlb).toBe(true);
    expect(a.hasPreviewGlb).toBe(true);
    expect(a.cameraSource).toBe("model");
    expect(a.renderFiles).toEqual(["hero.png"]);
    expect(a.mode).toBe("full");
    // A still run has no video fields.
    expect(a.video).toBeNull();
    expect(a.videoFps).toBeNull();
    expect(a.videoFramesRendered).toBeNull();
    expect(a.videoFramesExpected).toBeNull();
  });

  it("surfaces the animation capture fields when a video exists on disk", () => {
    const anim = runs.find((r) => r.stamp === "20260101-000300")!;
    expect(anim.task).toBe("spin-cube");
    expect(anim.mode).toBe("3d");
    // video is the served basename, gated on the file existing under renders/.
    expect(anim.video).toBe("animation.webm");
    expect(anim.videoFps).toBe(12);
    expect(anim.videoFramesRendered).toBe(24);
    expect(anim.videoFramesExpected).toBe(24);
    // hero.png remains the poster/thumbnail for animation runs.
    expect(anim.renderFiles).toEqual(["hero.png"]);
    // Capture-quality signals parse through from the capture dict.
    expect(anim.heroBlank).toBe(false);
    expect(anim.sceneObjects).toBe(5);
  });

  it("marks a run with no metrics.json as unknown with null numerics", () => {
    const c = runs.find((r) => r.stamp === "20260101-000200")!;
    expect(c.status).toBe("unknown");
    expect(c.doneDeclared).toBe(false);
    expect(c.costUsd).toBeNull();
    expect(c.toolCalls).toBeNull();
    expect(c.hasBlend).toBe(false);
    expect(c.hasGlb).toBe(false);
    // capture_result camera "fallback" → web "auto" (independent of missing metrics)
    expect(c.cameraSource).toBe("auto");
    expect(c.renderFiles).toEqual([]);
    // No metrics → no capture-quality verdicts: not blank, objects unknown.
    expect(c.heroBlank).toBe(false);
    expect(c.sceneObjects).toBeNull();
  });

  it("surfaces env-provenance fields when metrics.json carries them", () => {
    const anim = runs.find((r) => r.stamp === "20260101-000300")!;
    expect(anim.blenderVersion).toBe("5.1.0");
    expect(anim.startedAt).toBe("2026-01-01T00:03:00+00:00");
    expect(anim.finishedAt).toBe("2026-01-01T00:04:30+00:00");
    expect(anim.mcpAddonVersion).toBe("1.2");
    expect(anim.mcpServerVersion).toBe("1.2.0");
  });

  it("null-safe on old metrics.json that predates the provenance fields", () => {
    // demo-scene r1's fixture has no blender_version/timestamps/mcp_* keys —
    // an old run on disk must still parse, with those fields null (no crash).
    const old = runs.find((r) => r.stamp === "20260101-000000")!;
    expect(old.blenderVersion).toBeNull();
    expect(old.startedAt).toBeNull();
    expect(old.finishedAt).toBeNull();
    expect(old.mcpAddonVersion).toBeNull();
    expect(old.mcpServerVersion).toBeNull();
  });

  it("returns [] for a missing runs dir", () => {
    expect(listRuns(FIXTURE_DIR + "/does-not-exist")).toEqual([]);
  });
});

describe("mixed run-id / metrics formats (fixture fs)", () => {
  const runs = listRuns(FMT_DIR);
  const by = (stampSuffix: string) => runs.find((r) => r.stamp.endsWith(stampSuffix))!;

  it("resolves contestant from metrics.json slug over the id, normalized (both shapes)", () => {
    // metrics.slug wins over the id; legacy `<model>/raw` slugs normalize to canonical.
    expect(by("000300").contestant).toBe("glm-5.2");
    expect(by("000400").contestant).toBe("sonnet-5/think-low");
    expect(by("000500").contestant).toBe("sonnet-5");
  });

  it("normalizes the flattened dir slug when metrics.json is missing", () => {
    const noMetrics = by("000600");
    expect(noMetrics.contestant).toBe("glm-5.2");
    expect(noMetrics.status).toBe("unknown");
  });

  it("surfaces reasoning effort and the model_error status", () => {
    expect(by("000400").reasoning).toBe("low");
    expect(by("000400").status).toBe("model_error");
    expect(by("000300").reasoning).toBeNull();
  });

  it("prefers metrics harness over the id's 'unknown'", () => {
    expect(by("000300").harness).toBe("raw");
  });

  it("aggregates distinct slugs as distinct contestants (config is part of the identity)", () => {
    const { rows, totals } = aggregate(runs);
    const names = new Set(rows.map((r) => r.contestant));
    expect(names.has("sonnet-5")).toBe(true);
    expect(names.has("sonnet-5/think-low")).toBe(true); // separate row from sonnet-5
    expect(names.has("glm-5.2")).toBe(true);
    // The metrics-bearing glm run (000300) and the no-metrics flattened one
    // (000600) now normalize to the SAME `glm-5.2` identity, so 3 distinct.
    expect(totals.contestants).toBe(3);
  });
});

describe("orbit-video discovery (fixture fs)", () => {
  const runs = listRuns(ORBIT_DIR);
  const by = (stampSuffix: string) => runs.find((r) => r.stamp.endsWith(stampSuffix))!;

  it("surfaces orbitVideo as the served basename when the file exists on disk", () => {
    // Static run, no authored animation: orbit is its only video artifact.
    const orbitOnly = by("000100");
    expect(orbitOnly.orbitVideo).toBe("orbit.webm");
    // The authored-animation field stays distinct and null here.
    expect(orbitOnly.video).toBeNull();
  });

  it("keeps authored animation and orbit as two distinct fields on the same run", () => {
    const both = by("000200");
    expect(both.video).toBe("animation.webm");
    expect(both.orbitVideo).toBe("orbit.webm");
  });

  it("surfaces the .mp4 twin of each video only when it exists and is not empty", () => {
    const both = by("000200");
    expect(both.videoMp4).toBe("animation.mp4"); // twin on disk
    expect(both.orbitVideoMp4).toBeNull(); // webm there, twin not made yet
    expect(by("000100").orbitVideoMp4).toBeNull(); // a 0-byte twin is not a file to offer
    expect(by("000300").videoMp4).toBeNull(); // no video at all
  });

  it("is null when orbit metrics point at a file that is not on disk", () => {
    expect(by("000300").orbitVideo).toBeNull();
  });

  it("is null when the orbit basename is unsafe (even if such a file exists)", () => {
    // metrics.capture.orbit.video = "renders/o rbit.webm"; the space makes the
    // basename fail the safe-name gate before existence is ever consulted.
    expect(by("000400").orbitVideo).toBeNull();
  });

  it("is null (null-safe) for legacy metrics that carry no capture.orbit key", () => {
    expect(by("000000").orbitVideo).toBeNull();
  });
});

describe("getRun (fixture fs)", () => {
  it("parses the transcript, dropping system_prompt and bad lines", () => {
    const run = getRun("demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000", FIXTURE_DIR)!;
    expect(run).not.toBeNull();
    expect(run.transcript).toHaveLength(6);
    expect(run.transcript.some((e) => e.type === ("system_prompt" as never))).toBe(false);
    expect(run.systemPrompt).toBe("You are operating Blender through the provided tools.");
    const toolResult = run.transcript.find((e) => e.type === "tool_result")!;
    // Results are decoded into blocks and no longer cut at 400 chars (they collapse on the page).
    expect(toolResult.blocks?.map((b) => b.text).join("")).toContain("END");
  });

  it("returns null for unknown / malformed ids", () => {
    expect(getRun("does-not-exist", FIXTURE_DIR)).toBeNull();
    expect(getRun("demo-scene__x__raw__r9__20990101-000000", FIXTURE_DIR)).toBeNull();
  });
});

describe("system-prompt provenance (fixture fs)", () => {
  const runs = listRuns(FIXTURE_DIR);
  const by = (stamp: string) => runs.find((r) => r.stamp === stamp)!;

  it("surfaces the prompt provenance fields from metrics.json", () => {
    const run = by("20260101-000000");
    expect(run.systemPromptId).toBe("blender-bench");
    expect(run.systemPromptVersion).toBe("v6");
    expect(run.harnessPromptVersion).toBe("raw-v1");
    expect(run.categorySystemPromptId).toBe("animation");
    expect(run.categorySystemPromptVersion).toBe("v2");
  });

  it("maps an explicitly-null category overlay to null (not the string 'null')", () => {
    // The common case: metrics.json carries the keys with JSON null values.
    const run = by("20260101-000300");
    expect(run.systemPromptId).toBe("blender-bench");
    expect(run.categorySystemPromptId).toBeNull();
    expect(run.categorySystemPromptVersion).toBeNull();
  });

  it("null-safe on old metrics.json that predates the prompt fields", () => {
    // r2 (000200) has no metrics.json at all — it must still parse.
    const old = by("20260101-000200");
    expect(old.systemPromptId).toBeNull();
    expect(old.systemPromptVersion).toBeNull();
    expect(old.harnessPromptVersion).toBeNull();
    expect(old.categorySystemPromptId).toBeNull();
    expect(old.categorySystemPromptVersion).toBeNull();
  });

  it("surfaces the prompt blocks the run composed", () => {
    expect(by("20260101-000000").promptBlocks).toEqual([
      { id: "build-request-open", version: "v2" },
      { id: "build-request-close", version: "v2" },
    ]);
  });

  it("reports promptBlocks null (not []) when the run predates the field", () => {
    // [] would mean "composed no blocks"; null means "never recorded" — drift
    // must be able to tell those apart.
    expect(by("20260101-000300").promptBlocks).toBeNull();
  });

  it("drops malformed prompt_blocks entries rather than trusting them", () => {
    expect(by("20260101-000100").promptBlocks).toEqual([{ id: "build-request-open", version: "v2" }]);
  });

  it("distinguishes a recorded v1 from a run that never recorded a version", () => {
    // promptVersion defaults to "v1" for legacy runs, which erases the
    // difference; promptVersionRecorded preserves it so drift can say "unknown"
    // instead of wrongly claiming the run used v1.
    expect(by("20260101-000000").promptVersionRecorded).toBe("v1");
    expect(by("20260101-000300").promptVersionRecorded).toBeNull();
    expect(by("20260101-000300").promptVersion).toBe("v1");
  });
});

describe("readSystemPrompt (fixture fs)", () => {
  it("returns the exact composed prompt when the transcript has one", () => {
    expect(
      readSystemPrompt("demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000", FIXTURE_DIR),
    ).toEqual({
      state: "present",
      // Full text, untruncated — parseTranscriptLine's 400-char cap must not apply.
      text: "You are operating Blender through the provided tools.",
    });
  });

  it("reports 'withheld' when the security gate quarantined the transcript", () => {
    // spin-cube has a transcript.withheld marker and no transcript.jsonl. This is
    // NOT the same as having no prompt: the run definitely had one.
    expect(
      readSystemPrompt("spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000300", FIXTURE_DIR),
    ).toEqual({ state: "withheld", text: null });
  });

  it("reports 'absent' when the run has no transcript at all", () => {
    expect(
      readSystemPrompt("demo-scene__openai-gpt-5.6-luna__raw__r1__20260101-000100", FIXTURE_DIR),
    ).toEqual({ state: "absent", text: null });
  });

  it("reports 'absent' for a malformed or unknown run id", () => {
    expect(readSystemPrompt("not-a-valid-run-name", FIXTURE_DIR)).toEqual({ state: "absent", text: null });
    expect(readSystemPrompt("demo-scene__x__raw__r9__20990101-000000", FIXTURE_DIR)).toEqual({
      state: "absent",
      text: null,
    });
  });

  it("refuses to escape the runs root via a traversing id", () => {
    // parseRunId rejects these first; the containment check is the backstop.
    for (const id of ["../../../etc/passwd", "..__..__raw__r1__20260101-000000"]) {
      expect(readSystemPrompt(id, FIXTURE_DIR)).toEqual({ state: "absent", text: null });
    }
  });
});

describe("run archive (fixture fs)", () => {
  it("listRuns returns the ACTIVE pool only — excludes _archive and stamped runs", () => {
    const active = listRuns(ARCHIVE_DIR_FIX);
    const ids = active.map((r) => r.id);
    // The clean active run is present.
    expect(ids).toContain("demo__glm-5.2__r1__20260101-000000");
    // The nested _archive runs never surface via the top-level scan.
    expect(ids.some((id) => id.startsWith("old-scene"))).toBe(false);
    expect(ids.some((id) => id.startsWith("aborted-scene"))).toBe(false);
    // Defensive: a run still sitting in the active dir but carrying an archived
    // stamp is filtered out too, so it can never reach ratings/voting.
    expect(ids).not.toContain("lingering__glm-5.2__r1__20260101-000050");
    // Every active run is unarchived by construction.
    expect(active.every((r) => r.archived === null)).toBe(true);
  });

  it("listArchivedRuns returns the _archive runs newest-first with the stamp", () => {
    const archived = listArchivedRuns(ARCHIVE_DIR_FIX);
    // Newest-first by run-id stamp: 000100 (aborted) precedes 000000 (old).
    expect(archived.map((r) => r.id)).toEqual([
      "aborted-scene__glm-5.2__r1__20250101-000100",
      "old-scene__glm-5.2__r1__20250101-000000",
    ]);
    const old = archived.find((r) => r.task === "old-scene")!;
    expect(old.archived).toEqual({ reason: "prompt v2 — superseded by v3", at: "2026-07-20T00:00:00Z" });
    expect(old.status).toBe("ok");
  });

  it("tolerates minimal metrics on an aborted archived run", () => {
    const archived = listArchivedRuns(ARCHIVE_DIR_FIX);
    const aborted = archived.find((r) => r.task === "aborted-scene")!;
    expect(aborted.status).toBe("aborted");
    expect(aborted.archived?.reason).toBe("aborted mid-run (v2 wave, no metrics)");
    expect(aborted.costUsd).toBeNull();
  });

  it("returns [] from listArchivedRuns when there is no _archive dir", () => {
    expect(listArchivedRuns(FIXTURE_DIR)).toEqual([]);
  });

  it("getRun resolves a run living under _archive", () => {
    const run = getRun("old-scene__glm-5.2__r1__20250101-000000", ARCHIVE_DIR_FIX)!;
    expect(run).not.toBeNull();
    expect(run.archived?.reason).toBe("prompt v2 — superseded by v3");
  });

  it("resolveRunDir finds active and archived runs, null otherwise", () => {
    expect(resolveRunDir("demo__glm-5.2__r1__20260101-000000", ARCHIVE_DIR_FIX)).not.toBeNull();
    expect(resolveRunDir("old-scene__glm-5.2__r1__20250101-000000", ARCHIVE_DIR_FIX)).not.toBeNull();
    expect(resolveRunDir("nope__glm-5.2__r1__20250101-000000", ARCHIVE_DIR_FIX)).toBeNull();
    expect(resolveRunDir("not-a-valid-id", ARCHIVE_DIR_FIX)).toBeNull();
    // The reserved dir name is not itself a resolvable run.
    expect(resolveRunDir("_archive", ARCHIVE_DIR_FIX)).toBeNull();
  });
});

describe("aggregate (synthetic, no fs)", () => {
  function summary(over: Partial<RunSummary>): RunSummary {
    return {
      id: "x",
      task: "t",
      contestant: "c/raw",
      modelSlug: "c",
      model: null,
      harness: "raw",
      mode: "full",
      round: 1,
      stamp: "20260101-000000",
      status: "ok",
      doneDeclared: false,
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
      renderFiles: [],
      video: null,
      videoFps: null,
      videoFramesRendered: null,
      videoFramesExpected: null,
      orbitVideo: null,
      systemPromptId: null,
      systemPromptVersion: null,
      harnessPromptVersion: null,
      categorySystemPromptId: null,
      categorySystemPromptVersion: null,
      promptVersion: "v1",
      promptVersionRecorded: null,
      promptBlocks: null,
      archived: null,
      ...over,
    };
  }

  it("computes per-contestant rows and totals, ignoring null numerics", () => {
    const runs: RunSummary[] = [
      summary({ contestant: "a/raw", task: "t1", doneDeclared: true, costUsd: 0.2, toolCalls: 10, durationS: 100 }),
      summary({ contestant: "a/raw", task: "t2", doneDeclared: false, costUsd: null, toolCalls: null, durationS: null }),
      summary({ contestant: "b/raw", task: "t1", doneDeclared: true, costUsd: 0.4, toolCalls: 20, durationS: 200 }),
    ];
    const { rows, totals } = aggregate(runs);

    const a = rows.find((r) => r.contestant === "a/raw")!;
    expect(a.runs).toBe(2);
    expect(a.doneRate).toBe(0.5);
    expect(a.avgCost).toBeCloseTo(0.2);
    expect(a.avgCalls).toBe(10);
    expect(a.avgDurationS).toBe(100);

    expect(totals).toMatchObject({ contestants: 2, tasks: 2, runs: 3, votes: 0 });
    expect(totals.totalCostUsd).toBeCloseTo(0.6);
  });

  it("computes a completion rate from run status (ok vs failures), separate from done %", () => {
    const runs: RunSummary[] = [
      summary({ contestant: "a/raw", task: "t1", status: "ok", doneDeclared: false }),
      summary({ contestant: "a/raw", task: "t2", status: "ok", doneDeclared: false }),
      summary({ contestant: "a/raw", task: "t3", status: "model_error", doneDeclared: false }),
      summary({ contestant: "a/raw", task: "t4", status: "crash", doneDeclared: false }),
    ];
    const { rows } = aggregate(runs);
    const a = rows.find((r) => r.contestant === "a/raw")!;
    expect(a.completed).toBe(2);
    expect(a.completionRate).toBe(0.5);
    expect(a.doneRate).toBe(0);
  });

  it("yields null averages when a contestant has no numeric data", () => {
    const { rows, totals } = aggregate([summary({ contestant: "z/raw" })]);
    const z = rows.find((r) => r.contestant === "z/raw")!;
    expect(z.avgCost).toBeNull();
    expect(z.avgCalls).toBeNull();
    expect(z.doneRate).toBe(0);
    expect(totals.totalCostUsd).toBeNull();
  });
});

describe("newestContestant", () => {
  const run = (contestant: string, stamp: string) => ({ contestant, stamp }) as RunSummary;

  it("picks the contestant whose first run is the most recent", () => {
    // b's earliest run (0300) is later than a's earliest (0100), so b is newest.
    const runs = [
      run("a/raw", "20260101-010000"),
      run("a/raw", "20260101-040000"),
      run("b/raw", "20260101-030000"),
    ];
    expect(newestContestant(runs)).toBe("b/raw");
  });

  it("returns null when there are no runs", () => {
    expect(newestContestant([])).toBeNull();
  });
});

describe("renderFiles", () => {
  it("puts hero first and drops render names the route will not serve", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-renders-"));
    const run = path.join(root, "concept-to-model__gpt-6.2-astra-think-xhigh__r1__20261118-031618");
    fs.mkdirSync(path.join(run, "renders"), { recursive: true });
    fs.writeFileSync(path.join(run, "metrics.json"), JSON.stringify({ status: "ok" }));
    for (const f of ["The Red Finch.png", "Alpha.png", "hero.png", "turn_00.png"]) {
      fs.writeFileSync(path.join(run, "renders", f), "x");
    }
    const [r] = listRuns(root);
    expect(r.renderFiles).toEqual(["hero.png", "Alpha.png", "turn_00.png"]);
  });
});

describe("listRuns memo", () => {
  it("rebuilds a run's summary exactly when one of the files it reads changes", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "runs-memo-"));
    const id = "cabin-pond__sonnet-5-raw__r1__20260714-041206";
    const dir = path.join(root, id);
    fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
    const metrics = (status: string) => JSON.stringify({ slug: "sonnet-5/raw", task: "cabin-pond", status });
    fs.writeFileSync(path.join(dir, "metrics.json"), metrics("running"));
    try {
      const first = listRuns(root)[0];
      expect(first.status).toBe("running");
      expect(first.renderFiles).toEqual([]);
      expect(listRuns(root)[0]).not.toBe(first); // every caller gets its own object

      fs.writeFileSync(path.join(dir, "metrics.json"), metrics("ok")); // rewritten in place
      fs.writeFileSync(path.join(dir, "renders", "hero.png"), "png");
      fs.writeFileSync(path.join(dir, "scene.glb"), "glb");
      const second = listRuns(root)[0];
      expect(second.status).toBe("ok");
      expect(second.renderFiles).toEqual(["hero.png"]);
      expect(second.hasGlb).toBe(true);
      expect("sceneKeys" in second).toBe(true); // the lazy scene manifest read survives the memo

      fs.rmSync(dir, { recursive: true });
      expect(listRuns(root)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});


describe("public redaction of run text (defence in depth behind the publish gate)", () => {
  const RUN = "leak-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000500";
  const LEAK = "C:\\Users\\alice\\Downloads\\Telegram Desktop\\blender-bench-runner-windows\\harness\\x.py";
  function stage(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rd-redact-"));
    fs.mkdirSync(path.join(dir, RUN));
    fs.writeFileSync(path.join(dir, RUN, "metrics.json"), JSON.stringify({
      status: "error", task: "leak-scene", runner: "Northlab", errors: ["Traceback: File \"" + LEAK + "\", line 3"],
    }));
    fs.writeFileSync(path.join(dir, RUN, "transcript.jsonl"), [
      { type: "system_prompt", text: "work in C:\\Users\\alice\\tmp" },
      { ts: "t", type: "tool_result", name: "execute_blender_code", text: JSON.stringify({ status: "error", message: "File \"" + LEAK + "\"" }) },
      { ts: "t", type: "assistant", text: "proud of it, from 192.168.7.21" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    return dir;
  }

  it("redacts metrics errors, host fields, transcript events and the system prompt on the public site", () => {
    const dir = stage();
    try {
      const run = getRun(RUN, dir)!;
      expect(run.errors).toEqual(["Traceback: File \"<runner>\\harness\\x.py\", line 3"]);
      const result = run.transcript.find((e) => e.type === "tool_result")!;
      expect(result.blocks?.map((b) => b.text).join("")).toBe("File \"<runner>\\harness\\x.py\"");
      expect(run.transcript.find((e) => e.type === "assistant")?.text).toBe("proud of it, from <ip>");
      expect(run.systemPrompt).toBe("work in <home>\\tmp");
      expect(readSystemPrompt(RUN, dir).text).toBe("work in <home>\\tmp");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows the operator's local stack (BENCH_DEV=1) the raw text", () => {
    const dir = stage();
    process.env.BENCH_DEV = "1";
    try {
      const run = getRun(RUN, dir)!;
      expect(run.errors[0]).toContain(LEAK);
      expect(run.systemPrompt).toBe("work in C:\\Users\\alice\\tmp");
    } finally {
      delete process.env.BENCH_DEV;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
