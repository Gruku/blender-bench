import Link from "next/link";
import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import StatTiles from "@/components/StatTiles";
import { listRuns } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { buildModelPoints } from "@/lib/modelStats";
import { contestantLabel } from "@/lib/contestantLabel";
import { compareHref, bestCompareTaskByContestant } from "@/lib/compare";
import { isVariantRun } from "@/lib/variantRuns";
import { isVariantId } from "@/lib/taskVariants";
import { overallVotes } from "@/lib/dimensions";
import { buildDimensionStandings } from "@/lib/dimensionStats";
import ModelScatter from "@/components/ModelScatter";
import DimensionBoard from "@/components/DimensionBoard";
import MixedModeBoard from "@/components/MixedModeBoard";
import LeaderboardTable, { type BoardRow } from "@/components/LeaderboardTable";
import ProgressBoard from "@/components/ProgressBoard";
import { buildMixedStandings, buildModeStandings, runModeIndex, sameModeVotes } from "@/lib/modeStandings";
import { isRunMode, MODE_LABELS, RUN_MODES, type RunMode } from "@/lib/modes";
import { animatedTaskIds } from "@/lib/tasksData";
import { animationScopeCounts, isAnimationRun, parseBoardScope, runsInScope, votesInScope } from "@/lib/leaderboardScope";
import { taskIdLabel } from "@/lib/taskVariants";
import { bootstrapIntervalsCached, halfWidth, intervalDomain } from "@/lib/ratingIntervals";
import { firstRunDays, rankShifts } from "@/lib/modelProgress";
import { VOTE_FLOOR } from "@/lib/voteFloor";

export const dynamic = "force-dynamic";
export const metadata = pageMetadata({
  title: "AI leaderboard for 3D in Blender",
  description: "Which AI model builds the best 3D scenes in Blender? LLM ratings from blind human votes, with cost, time and tool calls per model.",
  path: "/leaderboard",
});

export default async function Leaderboard({
  searchParams,
}: {
  searchParams: Promise<{ task?: string; mode?: string; scope?: string }>;
}) {
  const { task, mode, scope: scopeParam } = await searchParams;
  const activeMode: RunMode = isRunMode(mode) ? mode : "full";
  const allRuns = listRuns();
  // Votes across a breaking prompt change are not comparable and never rate (lib/ratingVotes).
  const votes = listRatingVotes(allRuns);

  const taskSet = Array.from(new Set(allRuns.map((r) => r.task))).sort();
  // Scope: All (animated versions count like any task), Animation (votes on every animated task), or one task.
  const animatedTasks = animatedTaskIds();
  const scope = parseBoardScope({ task, scope: scopeParam }, new Set(taskSet));
  const active = scope.kind === "task" ? scope.task : "all";
  const animationScope = scope.kind === "animation";
  const animationCounts = animationScopeCounts(allRuns, animatedTasks);
  const runs = runsInScope(allRuns, scope, animatedTasks);

  // Scope votes to the filtered runs so the header counts match the standings.
  const scopedVotes = scope.kind === "all" ? votes : votesInScope(votes, runs);

  const overall = overallVotes(scopedVotes);
  const current = buildModeStandings(runs, overall).find((board) => board.mode === activeMode)!;
  const rows = current.rows;
  const decisiveVotes = current.decisiveVotes;
  const modeRuns = runs.filter((run) => run.mode === activeMode);
  const modeRunIds = new Set(modeRuns.map((run) => run.id));
  const modeScopedVotes = scopedVotes.filter(
    (vote) => modeRunIds.has(vote.run_a) && modeRunIds.has(vote.run_b),
  );
  const totalVotes = overallVotes(modeScopedVotes).length;
  const mixedRows = buildMixedStandings(runs, overall);
  // Dimension boards follow the selected mode too; cross-mode votes belong only
  // to the mixed ladder and never leak into a mode-specific read.
  const dimBoards = buildDimensionStandings(modeRuns, modeScopedVotes);

  // How sure each rating is: a bootstrap over the same votes the board was fit on.
  const boardVotes = sameModeVotes(overall, runModeIndex(runs), activeMode);
  // A model with fewer than VOTE_FLOOR decisive votes has no interval: with so few the bootstrap only echoes its opponents' spread.
  const provisional = new Set(rows.filter((r) => r.provisional).map((r) => r.contestant));
  const intervals = new Map(
    [
      ...bootstrapIntervalsCached(
        boardVotes,
        new Map(modeRuns.map((run) => [run.id, run.contestant])),
        new Map(rows.map((r) => [r.contestant, r.rating])),
      ),
    ].filter(([contestant]) => !provisional.has(contestant)),
  );
  const points = buildModelPoints(rows, { firstRunDays: firstRunDays(modeRuns), intervals });

  // Per-row compare deep link. With a task filter active every row ran that
  // scene, so compare there directly; on "all", pick each contestant's best
  // co-run scene. The second slot auto-fills on the compare page.
  // The scene comparison page shows scenes, so animated versions never take a compare link.
  const bestTask = active === "all" ? bestCompareTaskByContestant(modeRuns.filter((r) => !isVariantRun(r))) : null;
  const compareForRow = (contestant: string): string | null => {
    const t = active === "all" ? bestTask!.get(contestant) : active;
    return t && !isVariantId(t) ? compareHref(t, [contestant]) : null;
  };
  const boardRows: BoardRow[] = rows.map((row) => ({
    ...row,
    interval: intervals.get(row.contestant) ?? null,
    compare: compareForRow(row.contestant),
  }));
  const domain = intervalDomain(boardRows);

  // Headline numbers: who leads, how many are rated, how many votes stand behind it, how sure the ratings are.
  const leader = rows.find((r) => !r.provisional && r.rating !== null) ?? null;
  const ratedCount = rows.filter((r) => r.rating !== null).length;
  const widths = boardRows.filter((r) => r.rating !== null && r.interval).map((r) => halfWidth(r.interval!)).sort((a, b) => a - b);
  const typical = widths.length ? widths[Math.floor(widths.length / 2)] : null;
  const okRuns = modeRuns.filter((r) => r.status === "ok").length;

  // Scenes vs animating: only on the All scope, where both boards exist.
  const showProgress = scope.kind === "all";
  const sceneRuns = runs.filter((r) => !isAnimationRun(r, animatedTasks));
  const animRuns = runs.filter((r) => isAnimationRun(r, animatedTasks));
  const shifts = showProgress
    ? rankShifts(
        buildModeStandings(sceneRuns, overall).find((b) => b.mode === activeMode)!.rows,
        buildModeStandings(animRuns, overall).find((b) => b.mode === activeMode)!.rows,
      )
    : [];
  const animationVotes = showProgress ? overallVotes(votesInScope(votes, animRuns)).length : 0;

  const buildHref = (t: string, m: RunMode, animation = false) => {
    const params = new URLSearchParams();
    if (t !== "all") params.set("task", t);
    else if (animation) params.set("scope", "animation");
    if (m !== "full") params.set("mode", m);
    const query = params.toString();
    return query ? `/leaderboard?${query}` : "/leaderboard";
  };
  const taskHref = (t: string) => buildHref(t, activeMode);
  const modeHref = (m: RunMode) => buildHref(active, m, animationScope);
  const taskFilters = taskSet.map((t) => ({ key: t, label: taskIdLabel(t) }));
  const scopeLabel = animationScope ? "animated tasks" : active === "all" ? "all scenes" : taskIdLabel(active);

  return (
    <>
      <div className="page">
        <Masthead active="leaderboard" />
        <h1 className="sr-only">AI leaderboard: which model is best at 3D in Blender</h1>
      </div>

      <div className="sec">
        <div className="b8">
          <div className="b8-app b8-sticky">
            <div className="b8-top">
              <span className="b8-logo" aria-hidden="true"></span>
              <span className="b8-menus" aria-hidden="true">
                <span>File</span>
                <span>Edit</span>
                <span>Render</span>
                <span>Help</span>
              </span>
              <span className="b8-tab on">Leaderboard</span>
              <Link className="b8-tab" href="/gallery">
                Gallery
              </Link>
              <Link className="b8-tab" href="/vote">
                Vote
              </Link>
              <Link className="b8-tab" href="/runs">
                Runs
              </Link>
              <Link className="b8-tab" href="/tasks">
                Tasks
              </Link>
            </div>

            {/* Scope bar: what the whole page is showing, always on screen. */}
            <div className="b8-scope" data-testid="scope-bar">
              <div className="b8-hdr">
                <span className="b8-lbl">Scope:</span>
                <Link
                  href={taskHref("all")}
                  className={active === "all" && !animationScope ? "b8-wg on" : "b8-wg"}
                  aria-current={active === "all" && !animationScope ? "page" : undefined}
                  title="Every run, animated versions included"
                >
                  All
                </Link>
                <Link
                  href={buildHref("all", activeMode, true)}
                  className={animationScope ? "b8-wg on" : "b8-wg"}
                  aria-current={animationScope ? "page" : undefined}
                  title="Votes on every animated task: animated tasks and animated versions of scenes"
                  data-testid="board-animation"
                >
                  Animation ({animationCounts.tasks})
                </Link>
                {active !== "all" && (
                  <span className="b8-wg on" aria-current="page">
                    Task: {taskIdLabel(active)}
                  </span>
                )}
                <span className="b8-lbl b8-gap">Mode:</span>
                {RUN_MODES.map((m) => (
                  <Link
                    key={m}
                    href={modeHref(m)}
                    className={activeMode === m ? "b8-wg on" : "b8-wg"}
                    aria-current={activeMode === m ? "page" : undefined}
                  >
                    {MODE_LABELS[m]}
                  </Link>
                ))}
                <span className="right" data-testid="scope-status">
                  {scopeLabel} · {MODE_LABELS[activeMode]} · {rows.length} {rows.length === 1 ? "contestant" : "contestants"} · {totalVotes} {totalVotes === 1 ? "vote" : "votes"}
                </span>
              </div>
            </div>

            {/* Task filter: every task as a button on a wide screen; on a phone one line that names the chosen task and opens the list. */}
            <div className="b8-taskrow b8-desk" data-testid="task-filter">
              <span className="b8-lbl">Task filter:</span>
              {active !== "all" && (
                <Link href={taskHref("all")} className="b8-wg" title="Back to every scene">
                  clear filter ✕
                </Link>
              )}
              {taskFilters.map((f) => (
                <Link
                  key={f.key}
                  href={taskHref(f.key)}
                  className={active === f.key ? "b8-wg on" : "b8-wg"}
                  aria-current={active === f.key ? "page" : undefined}
                >
                  {f.label}
                </Link>
              ))}
            </div>
            <details className="b8-taskrow b8-mob" data-testid="task-filter-mobile">
              <summary>
                <span className="b8-lbl">Task filter:</span> <b>{active === "all" ? "none (all scenes)" : taskIdLabel(active)}</b>{" "}
                <span className="b8-lbl">· {taskFilters.length} tasks, tap to choose</span>
              </summary>
              <div className="b8-taskrow-list">
                {active !== "all" && (
                  <Link href={taskHref("all")} className="b8-wg">
                    clear filter ✕
                  </Link>
                )}
                {taskFilters.map((f) => (
                  <Link key={f.key} href={taskHref(f.key)} className={active === f.key ? "b8-wg on" : "b8-wg"}>
                    {f.label}
                  </Link>
                ))}
              </div>
            </details>

            {animationScope && (
              <div className="b8-hdr" data-testid="animation-board-note">
                <span className="b8-lbl">Animation board:</span>
                <span>
                  votes on {animationCounts.tasks} animated {animationCounts.tasks === 1 ? "task" : "tasks"} ({animationCounts.tasks - animationCounts.versions} animated, {animationCounts.versions} animated {animationCounts.versions === 1 ? "version" : "versions"} of scenes), {animationCounts.runs} runs. These votes also count in All.
                </span>
              </div>
            )}

            {/* A few numbers: who leads, how many are rated, how much evidence, how sure. */}
            <div className="b8-tiles" data-testid="leader-tiles">
              <StatTiles
                tone="dark"
                stats={[
                  {
                    label: leader ? `LEADER · ${contestantLabel(leader.contestant)}` : "LEADER · none rated yet",
                    value: leader?.rating == null ? "—" : String(leader.rating),
                  },
                  { label: "RATED / CONTESTANTS", value: `${ratedCount}/${rows.length}` },
                  { label: "DECISIVE VOTES", value: String(decisiveVotes) },
                  { label: "RUNS · OK", value: `${modeRuns.length} · ${okRuns}` },
                  { label: "TYPICAL ± (90%)", value: typical === null ? "—" : `±${typical}` },
                ]}
              />
            </div>

            <LeaderboardTable rows={boardRows} domain={domain} />
            <div className="b8-note">
              Rating is a Bradley–Terry fit, 1500 = the average rated model, 400 points = 10x the odds. The whisker is a 90% bootstrap
              interval over the votes: models whose whiskers overlap are not reliably ordered. <b>prov</b> = fewer than {VOTE_FLOOR} decisive votes, so no interval is drawn.
            </div>

            <div className="b8-charts">
              <div className="b8-charts-hd">
                <h2>Model comparison</h2>
                <span className="sub">
                  each point is a model ({MODE_LABELS[activeMode]}, {scopeLabel}) — pick Entered to see progress over time, hover for exact values
                </span>
              </div>
              <ModelScatter points={points} />
            </div>

            {showProgress && <ProgressBoard shifts={shifts} animationVotes={animationVotes} />}

            <DimensionBoard boards={dimBoards} />

            <MixedModeBoard rows={mixedRows} />

            <div className="b8-foot">
              <Link className="b8-vote" href="/vote">
                Vote A/B
              </Link>
              <Link className="b8-wg" href="/gallery">
                Gallery
              </Link>
              <Link className="b8-wg" href="/runs">
                Runs
              </Link>
              <span className="status">
                {decisiveVotes > 0
                  ? `bradley-terry fit over ${decisiveVotes} decisive vote${decisiveVotes === 1 ? "" : "s"}`
                  : "ratings appear after first votes — BT fit pending"}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
