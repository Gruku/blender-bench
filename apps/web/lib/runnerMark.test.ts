import { describe, expect, it } from "vitest";
import { ALL_RUNNERS, LOCAL_RUNNER, labelForKey, matchesRunner, ranOnKey, runnerFilterOptions, runnerKey, runnerLabel } from "./runnerMark";

const hub = { id: "renderbox-hub", name: "Renderbox (hub)", url: "https://example.com/hub/r/renderbox" };
const local = { id: "ab0c", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766" };

describe("runnerMark", () => {
  it("names the dev PC Local and drops the (hub) suffix", () => {
    expect(runnerLabel(local)).toBe("Local");
    expect(runnerLabel(hub)).toBe("Renderbox");
    expect(runnerKey(local)).toBe(LOCAL_RUNNER);
    expect(runnerKey(hub)).toBe("renderbox-hub");
    expect(labelForKey("gone-runner", [hub])).toBe("gone-runner");
  });
  it("marks a synced copy with the runner that made it, not the PC holding it", () => {
    const runners = [hub, local];
    expect(ranOnKey({ synced_from: "renderbox-hub", holders: [{ id: "ab0c", loopback: true }] }, runners)).toBe("renderbox-hub");
    expect(ranOnKey({ holders: [{ id: "ab0c", loopback: true }, { id: "renderbox-hub", loopback: false }] }, runners)).toBe("renderbox-hub");
    expect(ranOnKey({ holders: [{ id: "ab0c", loopback: true }] }, runners)).toBe(LOCAL_RUNNER);
    expect(ranOnKey({ synced_from: "ab0c" }, runners)).toBe(LOCAL_RUNNER);
  });
  it("offers All, Local, then each remote runner", () => {
    expect(runnerFilterOptions([hub, local])).toEqual([
      { key: ALL_RUNNERS, label: "All" }, { key: LOCAL_RUNNER, label: "Local" }, { key: "renderbox-hub", label: "Renderbox" },
    ]);
    expect(runnerFilterOptions([hub], [LOCAL_RUNNER]).map((o) => o.key)).toEqual([ALL_RUNNERS, LOCAL_RUNNER, "renderbox-hub"]);
    expect(matchesRunner(ALL_RUNNERS, "x")).toBe(true);
    expect(matchesRunner("x", "y")).toBe(false);
  });
});
