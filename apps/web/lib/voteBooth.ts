import "server-only";
import { getRunSummary, listRuns } from "./runsData";
import { listVotes } from "./votesData";
import { pickPair, type VotePair } from "./pairing";
import { buildVotePair } from "./voteSlots";
import { getTask, listTaskPromptVersions, loadBreakingTable, unpairableTaskIds } from "./tasksData";
import { versionNumber } from "./promptCompat";
import { pairsOnSharedMedium, taskCapturesVideo, taskDeliverable, votingNeedsVideo, type Deliverable } from "./autoView";
import { runNeedsSplat } from "./voteSplatGate";
import { nestVariants } from "./taskVariants";
import type { RunSummary } from "./runsData";
import { promptTextFor, type PromptBody } from "./promptVersions";
import type { BenchTask } from "./promptCompose";
import type { PairData } from "@/components/VotePanel";

/**
 * The brief shown to voters for a pair. A same-mode 3d game shows the 3d prompt
 * variant the contestants actually received; every other pairing (including a
 * cross-mode game) shows the shared base brief so both slots read identically.
 *
 * The brief is the one of the NEWEST prompt version either run recorded (from `versions`,
 * i.e. tasks/_versions plus the current file), not blindly the current one: a pair of two v1
 * runs must not be shown a v2 brief neither received. Pairs never cross a breaking change, so
 * both runs share an epoch and this one brief is fair to both and says nothing per model.
 * Falls back to the current brief when no recorded version (or its body) is available.
 */
export function promptForPair(pair: VotePair, task: BenchTask | null, versions: PromptBody[] = []): string {
  if (!task) return "";
  const both3d = pair.a.mode === "3d" && pair.b.mode === "3d";
  const newest = [pair.a.promptVersionRecorded, pair.b.promptVersionRecorded]
    .filter((v): v is string => versionNumber(v) !== null)
    .sort((x, y) => (versionNumber(y) ?? 0) - (versionNumber(x) ?? 0))[0];
  const body = newest ? versions.find((v) => v.version === newest) : undefined;
  const ofVersion = promptTextFor(body, both3d ? "3d" : "full");
  if (ofVersion) return ofVersion;
  return both3d && task.prompt3d ? task.prompt3d : task.prompt;
}

/**
 * Server-side bootstrap for the blind booth — shared by /vote and the landing
 * page so neither duplicates the pairing/tokenizing logic. Deals a fresh,
 * tokenized (name-free) pair; `taskFilter` limits which task's runs are paired.
 * A new call (page refresh) re-rolls the pair.
 */
export function bootstrapPair(taskFilter?: string): PairData | null {
  const runs = listRuns();
  const votes = listVotes();
  // Mostly compare contestants within one mode; reserve about one round in five
  // for cross-mode games that connect the mixed ladder.
  const crossMode = Math.random() < 0.2;
  const excludeTasks = unpairableTaskIds();
  // Runs on different sides of a breaking prompt change are never dealt together.
  const breaking = loadBreakingTable();
  // Scene-task runs are dealt only once their splat is done and ok, as far as the gate mode says (lib/voteSplatGate);
  // glb tasks are judged on their GLB.
  // A video task (capture: video, or an animate variant) is judged on its video, so it is neither gated on a splat nor
  // held to a shared 3D medium (lib/autoView taskOutputs).
  const kinds = new Map<string, { deliverable: Deliverable; capturesVideo: boolean }>();
  const kindOf = (run: RunSummary) => {
    let k = kinds.get(run.task);
    if (!k) {
      const task = getTask(run.task);
      kinds.set(run.task, k = { deliverable: taskDeliverable(task), capturesVideo: taskCapturesVideo(task) });
    }
    return k;
  };
  const needsSplat = (run: RunSummary) => runNeedsSplat(run, kindOf(run).deliverable, undefined, undefined, kindOf(run).capturesVideo);
  // Scene-task runs are dealt only with a partner that shows the same 3D medium (splat vs GLB never mix in a blind pair).
  const needsVideo = (run: RunSummary) => votingNeedsVideo(kindOf(run).deliverable, kindOf(run).capturesVideo);
  const sceneTask = (run: RunSummary) => pairsOnSharedMedium(kindOf(run).deliverable, kindOf(run).capturesVideo);
  let pair = pickPair(runs, votes, Math.random, taskFilter, { crossMode, excludeTasks, breaking, needsSplat, needsVideo, sceneTask });
  if (!pair && crossMode) pair = pickPair(runs, votes, Math.random, taskFilter, { excludeTasks, breaking, needsSplat, needsVideo, sceneTask });
  if (!pair) return null;
  const task = getTask(pair.task);
  // An animated version shows the scene it started from under each side; the source may sit in the archive.
  const byId = new Map(runs.map((r) => [r.id, r]));
  const sourceOf = (run: RunSummary) => (run.variant ? byId.get(run.variant.sourceRunId) ?? getRunSummary(run.variant.sourceRunId) : null);
  return buildVotePair(pair, promptForPair(pair, task, listTaskPromptVersions(pair.task)), task, sourceOf);
}

/**
 * Votable tasks that currently have at least one run (for the landing task cycler). An animated version follows its
 * base task directly, so the cycler walks "arm", then "arm · animated", then the next base.
 */
export function bootstrapTasks(): string[] {
  const hidden = unpairableTaskIds();
  const ids = Array.from(new Set(listRuns().map((r) => r.task))).filter((t) => !hidden.has(t));
  return nestVariants(ids);
}
