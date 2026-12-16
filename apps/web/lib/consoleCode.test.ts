// User intent: pin the "local console is stale" notice rules: only a reachable loopback console that says stale.
import { describe, expect, it } from "vitest";
import { parseConsoleCode, staleLocalConsoleNotice, type ProbedRunner } from "./consoleCode";

const stale = parseConsoleCode({ code: { state: "stale", reason: "started on a, checkout has b: 2 commits touch the console or harness", commits_behind: 2, files: ["harness/config.toml", 3] } })!;

describe("parseConsoleCode", () => {
  it("reads the console's verdict", () => {
    expect(stale).toEqual({ state: "stale", reason: "started on a, checkout has b: 2 commits touch the console or harness", commitsBehind: 2, files: ["harness/config.toml"] });
  });
  it("is null for a console without the field or a shape we don't know", () => {
    expect(parseConsoleCode({ service: "blender-bench-runner" })).toBeNull();
    expect(parseConsoleCode(null)).toBeNull();
    expect(parseConsoleCode({ code: "x" })).toBeNull();
    expect(parseConsoleCode({ code: { state: "weird" } })).toBeNull();
  });
});

describe("staleLocalConsoleNotice", () => {
  const local = (health: ProbedRunner["health"]): ProbedRunner => ({ url: "http://127.0.0.1:8766", health });
  it("shows for a stale loopback console, with the reason and the restart instruction", () => {
    const notice = staleLocalConsoleNotice([local({ reachable: true, code: stale })]);
    expect(notice?.reason).toContain("2 commits");
    expect(notice?.restart).toMatch(/station window/);
  });
  it("is silent when fresh, unknown, unreachable, or old", () => {
    expect(staleLocalConsoleNotice([local({ reachable: true, code: { ...stale, state: "fresh" } })])).toBeNull();
    expect(staleLocalConsoleNotice([local({ reachable: true, code: { ...stale, state: "unknown" } })])).toBeNull();
    expect(staleLocalConsoleNotice([local({ reachable: false, code: stale })])).toBeNull();
    expect(staleLocalConsoleNotice([local({ reachable: true, code: null })])).toBeNull();
    expect(staleLocalConsoleNotice([local(null)])).toBeNull();
  });
  it("never judges a remote runner", () => {
    expect(staleLocalConsoleNotice([{ url: "https://runner.example.invalid/hub/r/renderbox-hub", health: { reachable: true, code: stale } }])).toBeNull();
  });
});
