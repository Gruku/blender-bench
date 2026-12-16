// User intent: pin how animated-version runs are read from metrics.json and related to their source run: source states
// (active / archived / deleted / changed), the source -> animations index, no-motion as a tri-state, and archived animations
// staying out of the active pool.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRun, listRuns, variantSourceStates } from "./runsData";
import { isVariantRun, sourceStateOf, variantRunsBySource } from "./variantRuns";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "variant-runs-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const SRC = "arm__sonnet-5-raw__r1__20261201-100000";
const VAR = "arm~animate__sonnet-5-raw__r1__20261201-120000";
const put = (id: string, metrics: Record<string, unknown>, where = "") => {
  const dir = path.join(root, where, id);
  fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
  fs.writeFileSync(path.join(dir, "metrics.json"), JSON.stringify(metrics));
};
const variantMetrics = (over: Record<string, unknown> = {}, capture: Record<string, unknown> = {}) => ({
  slug: "sonnet-5/raw", task: "arm~animate", status: "ok", finished_at: "2026-12-01T12:30:00Z", prompt_version: "v1",
  variant: { kind: "animate", base_task: "arm", source_run_id: SRC, source_scene_sha256: "abc", source_finished_at: "2026-12-01T10:30:00Z", template_version: "v1", hint: "it waves", ...over },
  capture: { hero_blank: false, ...capture },
});
const sourceMetrics = (finished = "2026-12-01T10:30:00Z") => ({ slug: "sonnet-5/raw", task: "arm", status: "ok", finished_at: finished });

describe("variant run summaries", () => {
  it("reads the variant block, the base task and the source run id", () => {
    put(VAR, variantMetrics());
    const run = listRuns(root)[0];
    expect(run.task).toBe("arm~animate");
    expect(run.variant).toEqual({ kind: "animate", baseTask: "arm", sourceRunId: SRC, sourceSceneSha256: "abc", sourceFinishedAt: "2026-12-01T10:30:00Z", templateVersion: "v1", hint: "it waves" });
    expect(isVariantRun(run)).toBe(true);
  });

  it("a normal run has no variant, and a malformed block is ignored", () => {
    put(SRC, sourceMetrics());
    put("arm__glm-5-raw__r1__20261201-110000", { slug: "glm-5/raw", task: "arm", status: "ok", variant: { kind: "animate" } });
    const runs = listRuns(root);
    expect(runs.every((r) => r.variant === null)).toBe(true);
    expect(runs.some(isVariantRun)).toBe(false);
  });

  it("noMotion is a tri-state: true only when recorded true, null when unknown", () => {
    put(VAR, variantMetrics({}, { no_motion: true }));
    put("arm~animate__glm-5-raw__r1__20261201-130000", variantMetrics({}, { no_motion: false }));
    put("arm~animate__qwen-raw__r1__20261201-140000", variantMetrics());
    put("arm~animate__kimi-raw__r1__20261201-150000", variantMetrics({}, { no_motion: "yes" }));
    const by = Object.fromEntries(listRuns(root).map((r) => [r.id.split("__")[1], r.noMotion]));
    expect(by).toEqual({ "sonnet-5-raw": true, "glm-5-raw": false, "qwen-raw": null, "kimi-raw": null });
  });

  it("an archived animation is out of the active pool but still opens by id", () => {
    put(VAR, { ...variantMetrics(), archived: { reason: "superseded", at: "2026-12-02T00:00:00Z" } }, "_archive");
    expect(listRuns(root)).toEqual([]);
    expect(getRun(VAR, root)?.variant?.sourceRunId).toBe(SRC);
  });
});

describe("source state", () => {
  it("is active when the source is listed and finished when the animation started", () => {
    put(SRC, sourceMetrics());
    put(VAR, variantMetrics());
    expect(variantSourceStates(listRuns(root), root).get(VAR)).toBe("active");
  });

  it("is changed when the source finished again later", () => {
    put(SRC, sourceMetrics("2026-12-01T11:45:00Z"));
    put(VAR, variantMetrics());
    expect(variantSourceStates(listRuns(root), root).get(VAR)).toBe("changed");
  });

  it("is archived when the source moved to _archive", () => {
    put(SRC, { ...sourceMetrics(), archived: { reason: "superseded", at: "2026-12-02T00:00:00Z" } }, "_archive");
    put(VAR, variantMetrics());
    expect(variantSourceStates(listRuns(root), root).get(VAR)).toBe("archived");
  });

  it("is deleted when the source is nowhere", () => {
    put(VAR, variantMetrics());
    expect(variantSourceStates(listRuns(root), root).get(VAR)).toBe("deleted");
  });

  it("does not guess 'changed' without both finish times", () => {
    expect(sourceStateOf({ sourceFinishedAt: null }, { archived: false, finishedAt: "2026-12-01T11:00:00Z" })).toBe("active");
    expect(sourceStateOf({ sourceFinishedAt: "2026-12-01T10:00:00Z" }, { archived: false, finishedAt: null })).toBe("active");
  });
});

describe("variantRunsBySource", () => {
  it("groups animations by the run they came from, in the order given", () => {
    put(VAR, variantMetrics());
    put("arm~animate__sonnet-5-raw__r2__20261201-150000", variantMetrics());
    put("arm~animate__glm-5-raw__r1__20261201-160000", variantMetrics({ source_run_id: "arm__glm-5-raw__r1__20261201-100000" }));
    put(SRC, sourceMetrics());
    const index = variantRunsBySource(listRuns(root));
    expect(index.get(SRC)?.map((r) => r.id)).toEqual(["arm~animate__sonnet-5-raw__r2__20261201-150000", VAR]);
    expect(index.get("arm__glm-5-raw__r1__20261201-100000")).toHaveLength(1);
    expect(index.has("nope")).toBe(false);
  });
});
