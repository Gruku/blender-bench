// User intent: a linkable page per AI model that gathers everything about it — every run across harnesses and
// thinking levels, its ratings per mode, cost/time stats and its renders — so the user can share one URL per model.
import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import StatTiles from "@/components/StatTiles";
import JsonLd from "@/components/JsonLd";
import AnimatedTaskIcon from "@/components/AnimatedTaskIcon";
import { listRuns, type RunSummary } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { overallVotes } from "@/lib/dimensions";
import { buildModeStandings } from "@/lib/modeStandings";
import { rankByRating } from "@/lib/standings";
import { MODE_LABELS } from "@/lib/modes";
import { labForModel } from "@/lib/contestantLabel";
import { modelFullName, modelKey, variantLabel } from "@/lib/modelPage";
import { listTasks, animatedTaskIds } from "@/lib/tasksData";
import { taskTitleFor } from "@/lib/taskVariants";
import { runShortLabel, formatStampDate } from "@/lib/runLabel";
import { runArtifacts } from "@/lib/artifacts";
import { imageUrl } from "@/lib/imageUrl";
import { repairedAssetUrl } from "@/lib/runRepair";
import { compareHref } from "@/lib/compare";
import { isVariantRun } from "@/lib/variantRuns";
import { votesPerRun } from "@/lib/votesData";
import { breadcrumbJsonLd, clip, pageMetadata } from "@/lib/seo";

export const dynamic = "force-dynamic";

/** One block of the page: a titled panel (Era-B4 chrome) with a short note saying what it shows. */
function Section({ title, note, testid, children }: { title: string; note: string; testid?: string; children: ReactNode }) {
  return (
    <div className="b4" data-testid={testid}>
      <div className="b4-app">
        <div className="b4-hdr">
          <span className="menu"><b>{title}</b></span>
          <span className="right">{note}</span>
        </div>
        {children}
      </div>
    </div>
  );
}


function runsOf(model: string): RunSummary[] {
  return listRuns().filter((r) => modelKey(r.contestant) === model);
}

function mean(nums: (number | null)[]): number | null {
  const xs = nums.filter((v): v is number => v !== null);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}
const fmtCost = (v: number | null) => (v === null ? "—" : `$${v.toFixed(2)}`);
const fmtDur = (v: number | null) => (v === null ? "—" : v >= 120 ? `${Math.round(v / 60)} min` : `${Math.round(v)}s`);

export async function generateMetadata({ params }: { params: Promise<{ model: string }> }) {
  const model = decodeURIComponent((await params).model);
  const runs = runsOf(model).filter((r) => r.status === "ok");
  if (!runs.length) return {};
  const name = modelFullName(model);
  const tasks = new Set(runs.map((r) => r.task)).size;
  const frame = runs.filter((r) => !r.heroBlank).map((r) => runArtifacts(r).frames[0]).find(Boolean);
  return pageMetadata({
    title: `${name} in Blender: every run`,
    description: clip(`${runs.length} runs by ${name} on ${tasks} Blender ${tasks === 1 ? "task" : "tasks"}: renders, 3D scenes, ratings from blind votes, cost and time.`),
    path: `/models/${encodeURIComponent(model)}`,
    image: imageUrl(frame, 1280),
  });
}

export default async function ModelPage({ params }: { params: Promise<{ model: string }> }) {
  const model = decodeURIComponent((await params).model);
  const allRuns = listRuns();
  const runs = allRuns.filter((r) => modelKey(r.contestant) === model);
  if (!runs.length) notFound();

  const name = modelFullName(model);
  const lab = labForModel(model);
  const contestants = new Set(runs.map((r) => r.contestant));
  const okRuns = runs.filter((r) => r.status === "ok");
  const tasks = new Set(runs.map((r) => r.task));
  const totalCost = runs.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
  const tally = votesPerRun();
  const animated = animatedTaskIds();
  const titles = new Map(listTasks(undefined, { variants: true }).map((t) => [t.id, t.title]));
  const taskTitle = (id: string) => taskTitleFor(id, titles) ?? id;

  // The same ladders the leaderboard shows (one per mode, overall votes, prompt-compatible only), cut to this model's rows.
  const boards = buildModeStandings(allRuns, overallVotes(listRatingVotes(allRuns)));
  const standings = boards.flatMap((board) => {
    const ranks = rankByRating(board.rows);
    const ranked = board.rows.filter((r) => ranks.get(r.contestant) != null).length;
    return board.rows
      .filter((row) => contestants.has(row.contestant))
      .map((row) => ({ ...row, mode: board.mode, rank: ranks.get(row.contestant) ?? null, of: ranked }));
  });
  const best = standings.filter((s) => s.rank !== null).sort((a, b) => a.rank! - b.rank!)[0] ?? null;

  // Renders: newest finished run per task and variant, a picture to look at; failed runs stay in the table below.
  const shown = okRuns
    .filter((r) => r.renderFiles.length > 0 && !r.heroBlank)
    .sort((a, b) => taskTitle(a.task).localeCompare(taskTitle(b.task)) || b.stamp.localeCompare(a.stamp));
  const byNewest = [...runs].sort((a, b) => b.stamp.localeCompare(a.stamp));

  return (
    <>
      <JsonLd data={breadcrumbJsonLd([{ name: "Models", path: "/models" }, { name, path: `/models/${encodeURIComponent(model)}` }])} />
      <div className="page">
        <Masthead active="models" />
      </div>

      <div className="sec stack">
        <div className="ted-strip" data-testid="model-header">
          <h1 className="name as-title">{name}</h1>
          {lab && <span className="bl-num">Lab: {lab}</span>}
          <span className="bl-num">
            {contestants.size} {contestants.size === 1 ? "setup" : "setups"}
          </span>
          <Link className="bl-btn" href="/models">All models &rarr;</Link>
          <Link className="bl-btn" href="/leaderboard">Leaderboard &rarr;</Link>
        </div>

        <StatTiles
          tone="dark"
          stats={[
            { label: best ? `BEST RANK · ${MODE_LABELS[best.mode]}` : "RANK", value: best ? `#${best.rank} of ${best.of}` : "unranked", accent: true },
            { label: "RUNS · OK", value: `${runs.length} · ${okRuns.length}` },
            { label: "TASKS", value: String(tasks.size) },
            { label: "TOTAL COST", value: fmtCost(totalCost) },
            { label: "MEAN COST", value: fmtCost(mean(runs.map((r) => r.costUsd))) },
            { label: "MEAN TIME", value: fmtDur(mean(runs.map((r) => r.durationS))) },
          ]}
        />

        <Section testid="model-standings" title="RATINGS FROM BLIND VOTES" note="one row per setup and mode, same ladders as the leaderboard">
            <div className="bl-vp scrollx">
            <table>
              <tbody>
                <tr>
                  <th>SETUP</th>
                  <th>MODE</th>
                  <th className="r">RANK</th>
                  <th className="r">RATING</th>
                  <th className="r">VOTES</th>
                  <th className="r">RUNS</th>
                  <th className="r">DONE %</th>
                  <th className="r">AVG $</th>
                  <th className="r">AVG TIME</th>
                </tr>
                {standings.map((s) => (
                  <tr key={`${s.contestant}:${s.mode}`}>
                    <td>{variantLabel(s.contestant)}</td>
                    <td>{MODE_LABELS[s.mode]}</td>
                    <td className="r">{s.rank === null ? "—" : `#${s.rank} of ${s.of}`}</td>
                    <td className="r">
                      {s.rating === null ? "—" : s.rating}
                      {s.provisional && s.rating !== null ? " ·prov" : ""}
                    </td>
                    <td className="r">{s.votes}</td>
                    <td className="r">{s.runs}</td>
                    <td className="r">{Math.round(s.doneRate * 100)}</td>
                    <td className="r">{fmtCost(s.avgCost)}</td>
                    <td className="r">{fmtDur(s.avgDurationS)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </Section>

        <div className="b4">
          <div className="b4-app">
            <div className="b4-hdr">
              <span className="menu"><b>Renders by {name}</b></span>
              <span className="right">{shown.length} finished runs with a render</span>
            </div>
            {shown.length === 0 ? (
              <div className="gal-crumb">&gt; no finished renders yet</div>
            ) : (
              <div className="gal-grid" data-testid="model-renders">
                {shown.map((run) => {
                  const src = `/api/renders/${encodeURIComponent(run.id)}/${encodeURIComponent(run.renderFiles[0])}`;
                  return (
                    <div key={run.id} className="gal-card">
                      <Link prefetch={false} href={`/runs/${run.id}`} className="gal-cardlink">
                        <div className="gal-thumb">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img loading="lazy" decoding="async" className="render-img" src={imageUrl(repairedAssetUrl(src, run.repair)!, 960)} alt={`${taskTitle(run.task)} by ${name}`} />
                        </div>
                        <div className="gal-file">
                          {taskTitle(run.task)} <AnimatedTaskIcon animated={animated.has(run.task)} /> · {runShortLabel(run)}
                        </div>
                      </Link>
                      <div className="gal-meta">
                        <span className="who">{variantLabel(run.contestant)} · {MODE_LABELS[run.mode]}</span>
                        <span className="b4-pill">{run.doneDeclared ? "DONE ✓" : "NO DONE"}</span>
                      </div>
                      <div className="gal-actions">
                        <Link prefetch={false} className="b4-btn" href={`/tasks/${encodeURIComponent(run.task)}`}>TASK</Link>{" "}
                        {!isVariantRun(run) && (
                          <Link prefetch={false} className="b4-btn" href={compareHref(run.task, [run.contestant])}>COMPARE &rarr;</Link>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <Section testid="model-runs" title="EVERY RUN" note="newest first, failed runs included">
            <div className="bl-vp scrollx">
            <table>
              <tbody>
                <tr>
                  <th>RUN</th>
                  <th>DATE</th>
                  <th>TASK</th>
                  <th>SETUP</th>
                  <th>MODE</th>
                  <th>STATUS</th>
                  <th className="r">COST</th>
                  <th className="r">TIME</th>
                  <th className="r">CALLS</th>
                  <th className="r">VOTES W-L-T</th>
                </tr>
                {byNewest.map((run) => {
                  const t = tally.get(run.id) ?? { w: 0, l: 0, t: 0 };
                  return (
                    <tr key={run.id} className={run.status !== "ok" ? "sel" : undefined}>
                      <td><Link href={`/runs/${run.id}`}>{runShortLabel(run)}</Link></td>
                      <td>{formatStampDate(run.stamp)}</td>
                      <td>
                        <Link href={`/tasks/${encodeURIComponent(run.task)}`}>{taskTitle(run.task)}</Link> <AnimatedTaskIcon animated={animated.has(run.task)} />
                      </td>
                      <td>{variantLabel(run.contestant)}</td>
                      <td>{MODE_LABELS[run.mode]}</td>
                      <td>{run.status}</td>
                      <td className="r">{fmtCost(run.costUsd)}</td>
                      <td className="r">{fmtDur(run.durationS)}</td>
                      <td className="r">{run.toolCalls ?? "—"}</td>
                      <td className="r">{t.w}-{t.l}-{t.t}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          </Section>
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
