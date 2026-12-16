// Verifies the blind booth shows voters the exact brief the contestants
// received: the 3d variant only for a same-mode 3d game, the base brief otherwise.
import { describe, it, expect } from "vitest";
import { promptForPair } from "./voteBooth";
import type { VotePair } from "./pairing";
import type { RunSummary } from "./runsData";
import type { RunMode } from "./modes";
import type { BenchTask } from "./promptCompose";

function run(mode: RunMode): RunSummary {
  return { id: `r-${mode}`, task: "worn-boot", mode } as unknown as RunSummary;
}

function pair(aMode: RunMode, bMode: RunMode, aVer?: string, bVer?: string): VotePair {
  return {
    task: "worn-boot",
    a: { ...run(aMode), promptVersionRecorded: aVer ?? null } as RunSummary,
    b: { ...run(bMode), promptVersionRecorded: bVer ?? null } as RunSummary,
    isSideSwap: false,
    isRepeat: false,
  };
}

const task = (over: Partial<BenchTask>): BenchTask => ({
  id: "worn-boot",
  title: "Worn boot",
  category: "modeling",
  difficulty: 3,
  capture: "stills",
  prompt: "base brief",
  ...over,
});

describe("promptForPair", () => {
  it("uses the 3d variant when both runs are 3d and the task authored one", () => {
    expect(promptForPair(pair("3d", "3d"), task({ prompt3d: "3d brief" }))).toBe("3d brief");
  });

  it("falls back to the base brief for a 3d pair with no authored variant", () => {
    expect(promptForPair(pair("3d", "3d"), task({}))).toBe("base brief");
  });

  it("shows the base brief for a cross-mode pair even when a 3d variant exists", () => {
    expect(promptForPair(pair("3d", "full"), task({ prompt3d: "3d brief" }))).toBe("base brief");
  });

  it("shows the base brief for a same-mode non-3d pair", () => {
    expect(promptForPair(pair("full", "full"), task({ prompt3d: "3d brief" }))).toBe("base brief");
  });

  it("returns empty string when the task is missing", () => {
    expect(promptForPair(pair("3d", "3d"), null)).toBe("");
  });
});

describe("promptForPair shows the brief the runs actually received", () => {
  const versions = [
    { version: "v1", prompt: "A single goldfish.", prompt3d: "A goldfish, 3d." },
    { version: "v2", prompt: "A goldfish wearing a tiny gold crown." },
    { version: "v3", prompt: "A crowned goldfish in a bowl." },
  ];
  const current = task({ prompt: "A crowned goldfish in a bowl." });

  it("v1 vs v1 is shown the v1 brief, not the current one", () => {
    expect(promptForPair(pair("full", "full", "v1", "v1"), current, versions)).toBe("A single goldfish.");
  });
  it("a compatible v2 vs v3 pair is shown the newest version either run recorded (v3)", () => {
    expect(promptForPair(pair("full", "full", "v2", "v3"), current, versions)).toBe("A crowned goldfish in a bowl.");
    expect(promptForPair(pair("full", "full", "v3", "v2"), current, versions)).toBe("A crowned goldfish in a bowl.");
  });
  it("uses the version's 3d variant only when both runs are 3d", () => {
    expect(promptForPair(pair("3d", "3d", "v1", "v1"), current, versions)).toBe("A goldfish, 3d.");
    expect(promptForPair(pair("3d", "full", "v1", "v1"), current, versions)).toBe("A single goldfish.");
  });
  it("falls back to the current brief when no version is recorded or its body is missing", () => {
    expect(promptForPair(pair("full", "full"), current, versions)).toBe("A crowned goldfish in a bowl.");
    expect(promptForPair(pair("full", "full", "v9", "v9"), current, versions)).toBe("A crowned goldfish in a bowl.");
  });
});
