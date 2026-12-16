import { describe, expect, it } from "vitest";
import type { RunSummary } from "./runsData";
import type { VoteRecord } from "./votesData";
import {
  buildMixedStandings,
  buildModeStandings,
  runModeIndex,
  sameModeVotes,
} from "./modeStandings";

function run(
  id: string,
  task: string,
  contestant: string,
  mode: "full" | "oneshot" | "3d",
): RunSummary {
  return {
    id, task, contestant, modelSlug: contestant, model: null, harness: "raw", mode,
    round: 1, stamp: id, status: "ok", doneDeclared: true, toolCalls: null, turns: null,
    tokensIn: null, tokensOut: null, costUsd: null, durationS: null, errors: [],
    visionUsed: false, imagesDelivered: null, reasoning: null, hasBlend: false, hasGlb: false,
    hasLighting: false, cameraSource: null, renderFiles: ["hero.png"], video: null,
    videoFps: null, videoFramesRendered: null, videoFramesExpected: null, orbitVideo: null,
    blenderVersion: null, startedAt: null, finishedAt: null, mcpAddonVersion: null,
    mcpServerVersion: null, systemPromptId: null, systemPromptVersion: null,
    harnessPromptVersion: null, categorySystemPromptId: null, categorySystemPromptVersion: null,
    promptVersion: "v1", promptVersionRecorded: null, promptBlocks: null,
  };
}

function vote(run_a: string, run_b: string, winner: "a" | "b" = "a"): VoteRecord {
  return {
    ts: "t", task: "t", run_a, run_b, winner, rater: "o", session: "s",
    presented_order: "ab", is_repeat: false, is_side_swap: false,
  };
}

describe("sameModeVotes", () => {
  it("keeps only votes whose two runs share the selected mode", () => {
    const runs = [
      run("a", "t", "A", "full"),
      run("b", "t", "B", "full"),
      run("c", "t", "C", "oneshot"),
    ];
    const votes = [vote("a", "b"), vote("a", "c")];
    expect(sameModeVotes(votes, runModeIndex(runs), "full")).toEqual([votes[0]]);
  });
});

describe("buildModeStandings", () => {
  it("fits each mode only from its within-mode games", () => {
    const runs = [
      run("a", "t", "A", "full"), run("b", "t", "B", "full"),
      run("c", "t", "A", "oneshot"), run("d", "t", "B", "oneshot"),
    ];
    const boards = buildModeStandings(runs, [vote("a", "b"), vote("d", "c")]);
    expect(boards.find((x) => x.mode === "full")!.rows[0].contestant).toBe("A");
    expect(boards.find((x) => x.mode === "oneshot")!.rows[0].contestant).toBe("B");
    expect(boards.find((x) => x.mode === "3d")!.rows).toEqual([]);
  });
});

describe("buildMixedStandings", () => {
  it("keys entries by contestant and mode, including same-contestant cross-mode games", () => {
    const runs = [run("a", "t", "A", "full"), run("b", "t", "A", "oneshot")];
    const rows = buildMixedStandings(runs, [vote("a", "b")]);
    const full = rows.find((r) => r.contestant === "A" && r.mode === "full")!;
    const oneshot = rows.find((r) => r.contestant === "A" && r.mode === "oneshot")!;
    expect(full.runs).toBe(1);
    expect(oneshot.runs).toBe(1);
    expect(full.rating).not.toBeNull();
    expect(full.rating!).toBeGreaterThan(oneshot.rating!);
  });
});
