import "server-only";
import fs from "node:fs";
import path from "node:path";
import { productionCache } from "./productionCache";
import type { VoteDimension, DimensionVerdict } from "./dimensions";

/**
 * Append-only vote log. Votes live in the harness `data/votes.jsonl` — one JSON
 * object per line, never rewritten. Missing/dir/file are created on first write.
 */

export type VoteWinner = "a" | "b" | "tie" | "both_bad";

export type VoteRecord = {
  ts: string;
  task: string;
  run_a: string;
  run_b: string;
  winner: VoteWinner;
  rater: string;
  session: string;
  presented_order: "ab" | "ba";
  is_repeat: boolean;
  is_side_swap: boolean;
  /**
   * Which ladder this vote feeds (web-launch-017). Absent === "overall" so every
   * pre-tiered vote on disk stays a valid overall vote. A lens round records the
   * one-keypress verdict as one of the four dimensions instead.
   */
  dimension?: "overall" | VoteDimension;
  /** Optional pre-reveal chip verdicts, per dimension (only on overall votes). */
  dimensions?: Partial<Record<VoteDimension, DimensionVerdict>>;
  /** Where the vote was cast. Absent = the site itself; "embed" = the iframe widget (/embed/vote); "gallery" = the one-click strip on /gallery. Ratings ignore it. */
  source?: "embed" | "gallery";
  /** Hostname of the page that embedded the widget, when the browser told us (embed votes only). */
  embed_host?: string;
};

/** Per-run tally: wins, losses, ties (both_bad is not counted here). */
export type RunTally = { w: number; l: number; t: number };

/** Resolve the data directory: env override, else repo-root `data/`. */
export function dataDir(): string {
  return process.env.BENCH_DATA_DIR || path.resolve(process.cwd(), "..", "..", "data");
}

function votesFile(root: string): string {
  return path.join(root, "votes.jsonl");
}

/** Append one vote as a JSON line, creating the dir/file if needed. */
export function appendVote(vote: VoteRecord, root: string = dataDir()): void {
  fs.mkdirSync(root, { recursive: true });
  fs.appendFileSync(votesFile(root), JSON.stringify(vote) + "\n", "utf8");
}

/** All votes on disk; unparseable lines are skipped. */
const cachedVotes = productionCache<VoteRecord[]>(5_000);
export function listVotes(root: string = dataDir()): VoteRecord[] {
  // Check file metadata so a just-submitted vote is visible immediately, even
  // when the page and API live in separate Next module instances.
  try {
    const file = votesFile(root);
    const stat = fs.statSync(file);
    return cachedVotes(`${path.resolve(file)}:${stat.size}:${stat.mtimeMs}`, () => readVotes(root));
  } catch {
    return [];
  }
}

function readVotes(root: string): VoteRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(votesFile(root), "utf8");
  } catch {
    return [];
  }
  const votes: VoteRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const v = JSON.parse(trimmed);
      if (v && typeof v.run_a === "string" && typeof v.run_b === "string" && typeof v.winner === "string") {
        votes.push(v as VoteRecord);
      }
    } catch {
      // skip malformed line
    }
  }
  return votes;
}

/** Win/loss/tie tally per run id. `both_bad` is excluded (neither side wins). */
export function votesPerRun(votes: VoteRecord[] = listVotes()): Map<string, RunTally> {
  const tally = new Map<string, RunTally>();
  const bump = (id: string, key: keyof RunTally) => {
    const t = tally.get(id) ?? { w: 0, l: 0, t: 0 };
    t[key] += 1;
    tally.set(id, t);
  };
  for (const v of votes) {
    if (v.winner === "a") {
      bump(v.run_a, "w");
      bump(v.run_b, "l");
    } else if (v.winner === "b") {
      bump(v.run_b, "w");
      bump(v.run_a, "l");
    } else if (v.winner === "tie") {
      bump(v.run_a, "t");
      bump(v.run_b, "t");
    }
    // both_bad: recorded as a vote but not a per-run W/L/T outcome
  }
  return tally;
}
