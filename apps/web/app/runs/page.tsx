import Link from "next/link";
import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import { aggregate, listRuns, listArchivedRuns } from "@/lib/runsData";
import { votesPerRun } from "@/lib/votesData";
import { contestantLabel } from "@/lib/contestantLabel";
import { modelHref } from "@/lib/modelPage";
import { runShortLabel, formatStampDate } from "@/lib/runLabel";
import StatTiles from "@/components/StatTiles";
import AnimatedTaskIcon from "@/components/AnimatedTaskIcon";
import { animatedTaskIds } from "@/lib/tasksData";
import type { RunSummary } from "@/lib/runsData";

export const dynamic = "force-dynamic";
export const metadata = pageMetadata({
  title: "Every AI benchmark run",
  description: "The full log of AI models working in Blender: renders, cost, duration, tool calls and transcript for each run.",
  path: "/runs",
});

function fmtCost(v: number | null): string {
  return v === null ? "—" : `$${v.toFixed(2)}`;
}
function fmtDur(v: number | null): string {
  return v === null ? "—" : `${Math.round(v)}s`;
}
function fmtInt(v: number | null): string {
  return v === null ? "—" : String(Math.round(v));
}
function mean(runs: RunSummary[], get: (r: RunSummary) => number | null): number | null {
  const nums = runs.map(get).filter((v): v is number => v !== null);
  return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
}

export default function RunLog() {
  const animated = animatedTaskIds();
  const runs = listRuns();
  const archived = listArchivedRuns();
  const { totals } = aggregate(runs);
  const tally = votesPerRun();
  const tasks = new Set(runs.map((r) => r.task)).size;
  const contestants = new Set(runs.map((r) => r.contestant)).size;
  const meanCost = mean(runs, (r) => r.costUsd);
  const meanDur = mean(runs, (r) => r.durationS);
  const meanCalls = mean(runs, (r) => r.toolCalls);

  return (
    <>
      <div className="page">
        <Masthead active="runs" />
      </div>

      <div className="sec">
        <div className="ng">
          <div className="ng-frame">
            <h1 className="ng-title as-title">
              BLENDERBENCH AI — RUN LOG <span className="id">neogeo / eindhoven — node 03</span>
            </h1>
            <div className="ng-body">
              <div className="scrollx" style={{ flex: 1, minWidth: 0 }}>
                <div className="ng-crt">
                  <div className="hd">
                    {runs.length} RUNS — {tasks} TASKS — {contestants} CONTESTANTS
                  </div>
                  {runs.length > 0 && (
                    <StatTiles
                      tone="crt"
                      stats={[
                        { label: "Runs", value: String(runs.length), accent: true },
                        { label: "Total cost", value: fmtCost(totals.totalCostUsd), accent: true },
                        { label: "Mean cost", value: fmtCost(meanCost) },
                        { label: "Mean time", value: fmtDur(meanDur) },
                        { label: "Mean calls", value: fmtInt(meanCalls) },
                      ]}
                    />
                  )}
                  {runs.length === 0 ? (
                    <div style={{ marginTop: 8 }}>&gt; no runs on disk — bench idle</div>
                  ) : (
                    <table>
                      <tbody>
                        <tr>
                          <th>RUN</th>
                          <th>DATE</th>
                          <th>TASK</th>
                          <th>PROMPT</th>
                          <th>CONTESTANT</th>
                          <th>STATUS</th>
                          <th>DONE</th>
                          <th>COST</th>
                          <th>TIME</th>
                          <th>CALLS</th>
                          <th>VOTES W-L-T</th>
                        </tr>
                        {runs.map((run) => {
                          const t = tally.get(run.id) ?? { w: 0, l: 0, t: 0 };
                          return (
                            <tr key={run.id} className={run.status !== "ok" ? "err" : undefined}>
                              <td>
                                <Link href={`/runs/${run.id}`}>{runShortLabel(run)}</Link>
                              </td>
                              <td>{formatStampDate(run.stamp)}</td>
                              <td>{run.task} <AnimatedTaskIcon animated={animated.has(run.task)} /></td>
                              <td>{run.promptVersion}</td>
                              <td><Link href={modelHref(run.contestant)}>{contestantLabel(run.contestant)}</Link></td>
                              <td>{run.status}</td>
                              <td>{run.doneDeclared ? "✓" : "✗"}</td>
                              <td>{fmtCost(run.costUsd)}</td>
                              <td>{fmtDur(run.durationS)}</td>
                              <td>{fmtInt(run.toolCalls)}</td>
                              <td>
                                {t.w}-{t.l}-{t.t}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                  {archived.length > 0 && (
                    <details className="archive-group">
                      <summary>
                        ARCHIVE — {archived.length} RETIRED RUN{archived.length === 1 ? "" : "S"}{" "}
                        <span className="dim">(superseded prompt versions — excluded from ranks &amp; voting)</span>
                      </summary>
                      <div className="scrollx">
                        <table>
                          <tbody>
                            <tr>
                              <th>RUN</th>
                              <th>DATE</th>
                              <th>TASK</th>
                              <th>CONTESTANT</th>
                              <th>STATUS</th>
                              <th></th>
                              <th>REASON</th>
                            </tr>
                            {archived.map((run) => (
                              <tr key={run.id}>
                                <td>
                                  <Link href={`/runs/${run.id}`}>{runShortLabel(run)}</Link>
                                </td>
                                <td>{formatStampDate(run.stamp)}</td>
                                <td>{run.task} <AnimatedTaskIcon animated={animated.has(run.task)} /></td>
                                <td><Link href={modelHref(run.contestant)}>{contestantLabel(run.contestant)}</Link></td>
                                <td>{run.status}</td>
                                <td>
                                  <span className="archive-badge">ARCHIVED</span>
                                </td>
                                <td>{run.archived?.reason ?? "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  )}
                  {runs.length > 0 && (
                    <div style={{ marginTop: 8 }}>
                      &gt; select a run to inspect <span className="cur"></span>
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div className="ng-foot">
              <Link href="/leaderboard">F1 RANKS</Link>
              <Link href="/gallery">F2 GALLERY</Link>
              <Link href="/vote">F9 VOTE</Link>
              <Link href="/">ESC QUIT</Link>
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
