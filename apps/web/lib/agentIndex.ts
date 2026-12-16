// User intent: AI agents should be able to discover the benchmark and read its results without scraping pages:
// /llms.txt says what the site is and where things are, /leaderboard.json is the ranking as data.
import { contestantLabel } from "./contestantLabel";
import { overallVotes } from "./dimensions";
import { buildModeStandings } from "./modeStandings";
import { listRatingVotes } from "./ratingVotes";
import { listRuns } from "./runsData";
import { BRAND, SITE_DESCRIPTION } from "./seo";
import { SITE_URL } from "./site";
import type { StandingRow } from "./standings";
import { listTasks } from "./tasksData";

/** The board /leaderboard opens on (full mode, every task), so agents and people read the same numbers. */
export function defaultBoard(): { rows: StandingRow[]; decisiveVotes: number } {
  const runs = listRuns();
  const board = buildModeStandings(runs, overallVotes(listRatingVotes(runs))).find((b) => b.mode === "full")!;
  return { rows: board.rows, decisiveVotes: board.decisiveVotes };
}

export function leaderboardData(rows: StandingRow[], decisiveVotes: number) {
  return {
    name: BRAND,
    about: SITE_DESCRIPTION,
    page: `${SITE_URL}/leaderboard`,
    method: "Bradley–Terry ratings from blind pairwise human votes; \"provisional\" means too few votes to rank yet.",
    mode: "full",
    decisiveVotes,
    models: rows.map((r, i) => ({
      rank: r.provisional || r.rating === null ? null : i + 1,
      model: contestantLabel(r.contestant),
      id: r.contestant,
      rating: r.rating,
      votes: r.votes,
      provisional: r.provisional,
      runs: r.runs,
      completionRate: r.completionRate,
      avgCostUsd: r.avgCost,
      avgDurationSeconds: r.avgDurationS,
      avgToolCalls: r.avgCalls,
    })),
  };
}

export function llmsText(rows: StandingRow[], tasks: { id: string; title: string; status?: string }[]): string {
  const ranked = rows.filter((r) => !r.provisional && r.rating !== null).slice(0, 10);
  const link = (name: string, path: string, note: string) => `- [${name}](${SITE_URL}${path}): ${note}`;
  return [
    `# ${BRAND}`,
    "",
    `> ${SITE_DESCRIPTION}`,
    "",
    "Also written Blender-Bench or BlenderBench. Each AI model gets the same brief and a real Blender, and builds the scene through tool calls (Blender MCP). People vote on blind pairs of the results.",
    "",
    "## Pages",
    link("Leaderboard", "/leaderboard", "ratings, cost and time per model"),
    link("Tasks", "/tasks", "every brief the models are given"),
    link("Runs", "/runs", "every run, each with renders, 3D scene and transcript"),
    link("Compare", "/sandbox", "models side by side on one brief"),
    link("Methodology", "/methodology", "how runs are made and scored"),
    "",
    "## Data",
    link("Leaderboard as JSON", "/leaderboard.json", "the current ranking"),
    link("Sitemap", "/sitemap.xml", "every run and task page"),
    "",
    "## Current ranking",
    ...(ranked.length
      ? ranked.map((r, i) => `${i + 1}. ${contestantLabel(r.contestant)}: rating ${Math.round(r.rating!)} from ${r.votes} votes`)
      : ["No model has enough votes to be ranked yet."]),
    "",
    "## Tasks",
    ...tasks.filter((t) => t.status !== "calibration").map((t) => `- [${t.title}](${SITE_URL}/tasks/${t.id})`),
    "",
  ].join("\n");
}

export function currentLlmsText(): string {
  return llmsText(defaultBoard().rows, listTasks());
}
