// User intent: the DOWNLOAD HTML button's urls, wording and holder choice stay right without a browser.
import { describe, expect, it } from "vitest";
import { fmtBytes, pickHolder, shareButton, shareFileUrl, shareLine, shareStatusUrl, type ShareStatus } from "./splatShare";

const st = (state: ShareStatus["state"], extra: Partial<ShareStatus> = {}): ShareStatus => ({ run_id: "r", state, filename: "task__model__r1.html", ...extra });

describe("splat share urls", () => {
  it("go through the runner proxy, for the chosen runner, with the run id encoded", () => {
    expect(shareStatusUrl("a b__c")).toBe("/api/dev/runner/api/runs/a%20b__c/splat-html");
    expect(shareFileUrl("run", "renderbox-hub")).toBe("/api/dev/runner/api/runs/run/splat-html/file?bench_runner=renderbox-hub");
  });
});

describe("share button", () => {
  it("is a live DOWNLOAD HTML button when idle, ready or failed", () => {
    for (const phase of ["idle", "ready", "error"] as const) {
      expect(shareButton(phase)).toMatchObject({ label: "DOWNLOAD HTML", disabled: false });
    }
  });
  it("is disabled and says what it is doing while it works", () => {
    expect(shareButton("finding")).toMatchObject({ disabled: true, label: expect.stringContaining("FINDING") });
    expect(shareButton("starting").disabled).toBe(true);
    expect(shareButton("packing")).toMatchObject({ disabled: true, label: "PACKING HTML…" });
  });
});

describe("share line", () => {
  it("shows the newest progress line and the elapsed time while packing", () => {
    const line = shareLine("packing", st("packing", { messages: ["r: building level 0 (1,000 splats)", "r: level 0 is 40.0 MB, over 30 MB; trying coarser"], seconds: 75 }), null);
    expect(line).toEqual({ tone: "info", text: "level 0 is 40.0 MB, over 30 MB; trying coarser · 1 min 15 s" });
  });
  it("gives the size and detail once ready", () => {
    expect(shareLine("ready", st("ready", { bytes: 12_600_000, level: 1, splats: 1234567 }), null)).toEqual({
      tone: "good", text: "Ready · 12.6 MB · LOD 1 · 1,234,567 splats",
    });
  });
  it("is a clear error for a failure, a missing splat or a missing tool", () => {
    expect(shareLine("error", null, "splat-transform is not installed (scripts/install-runner-tools.ps1)")).toMatchObject({ tone: "bad", text: expect.stringContaining("not installed") });
    expect(shareLine("idle", st("unavailable", { reason: "no splat" }), null, "Renderbox")).toEqual({ tone: "bad", text: "No downloadable splat on Renderbox: no splat." });
  });
  it("says nothing before anything happened", () => {
    expect(shareLine("idle", null, null)).toBeNull();
  });
});

describe("holders and sizes", () => {
  it("prefers a console that already has the page, then one that is packing, then any with a splat", () => {
    const picked = pickHolder([{ id: "a", status: st("unavailable") }, { id: "b", status: st("none") }, { id: "c", status: st("ready") }, { id: "d", status: st("packing") }]);
    expect(picked?.id).toBe("c");
    expect(pickHolder([{ id: "a", status: st("unavailable") }, { id: "b", status: st("none") }])?.id).toBe("b");
    expect(pickHolder([])).toBeNull();
  });
  it("formats bytes", () => {
    expect(fmtBytes(12_600_000)).toBe("12.6 MB");
    expect(fmtBytes(40_000)).toBe("40 KB");
  });
});
