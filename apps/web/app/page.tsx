import Link from "next/link";
import Masthead from "@/components/Masthead";
import JsonLd from "@/components/JsonLd";
import { websiteJsonLd } from "@/lib/seo";
import Roadmap from "@/components/Roadmap";
import SiteFooter from "@/components/SiteFooter";
import VoteBooth from "@/components/VoteBooth";
import { listRuns, type RunSummary } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { buildModeStandings } from "@/lib/modeStandings";
import { bootstrapPair, bootstrapTasks } from "@/lib/voteBooth";
import { contestantLabel } from "@/lib/contestantLabel";
import { overallVotes } from "@/lib/dimensions";
import { computeSiteFacts } from "@/lib/siteFacts";
import { animatedTaskIds, listTasks } from "@/lib/tasksData";
import { pickAnimatedExample, pickSplatExample } from "@/lib/homeExample";
import { renderUrl } from "@/lib/artifacts";
import { imageUrl } from "@/lib/imageUrl";
import { repairedAssetUrl } from "@/lib/runRepair";
import { taskIdLabel } from "@/lib/taskVariants";

export const dynamic = "force-dynamic";

function ExampleCard({
  run,
  kind,
  title,
  blurb,
  action,
}: {
  run: RunSummary;
  kind: "splat" | "animated";
  title: string;
  blurb: string;
  action: string;
}) {
  const hero = run.renderFiles[0] ? repairedAssetUrl(renderUrl(run.id, run.renderFiles[0]), run.repair) : null;
  const video = kind === "animated" && run.video ? repairedAssetUrl(renderUrl(run.id, run.video), run.repair) : null;
  return (
    <div className="ex-card" data-testid={`example-${kind}`}>
      <Link prefetch={false} href={`/runs/${run.id}`} className="ex-media" aria-label={`${title}: open ${taskIdLabel(run.task)} by ${contestantLabel(run.contestant)}`}>
        {video ? (
          <video className="render-video" src={video} poster={hero ? imageUrl(hero, 960) : undefined} muted loop playsInline autoPlay preload="metadata" />
        ) : hero ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="render-img" src={imageUrl(hero, 960)} alt={`${taskIdLabel(run.task)} by ${contestantLabel(run.contestant)}`} loading="lazy" decoding="async" />
        ) : (
          <div className="nocap">NO CAPTURE</div>
        )}
        <span className="ex-tag">{kind === "splat" ? "3D SPLAT" : "ANIMATED"}</span>
      </Link>
      <div className="ex-body">
        <h3>{title}</h3>
        <p>{blurb}</p>
        <div className="ex-meta">
          {taskIdLabel(run.task)} · {contestantLabel(run.contestant)}
        </div>
        <Link prefetch={false} className="ex-go" href={`/runs/${run.id}`}>
          {action} &rarr;
        </Link>
      </div>
    </div>
  );
}

export default async function Home({ searchParams }: { searchParams: Promise<{ task?: string }> }) {
  const { task } = await searchParams;
  const runs = listRuns();
  const votes = listRatingVotes(runs);
  // Mini ladder is the leaderboard's default board (overall votes, Full mode), so the numbers match what /leaderboard opens on.
  const overall = overallVotes(votes);
  const { rows } = buildModeStandings(runs, overall).find((board) => board.mode === "full")!;
  const facts = computeSiteFacts(runs, listTasks(), overall.length);

  const tasks = bootstrapTasks();
  const activeTask = task && tasks.includes(task) ? task : "all";
  const pair = bootstrapPair(activeTask === "all" ? undefined : activeTask);

  const top = rows.slice(0, 5);
  const splatExample = pickSplatExample(runs);
  const animatedExample = pickAnimatedExample(runs, animatedTaskIds());
  const boothTop = rows
    .slice(0, 3)
    .map((r) => ({ label: contestantLabel(r.contestant), score: r.rating === null ? "—" : String(r.rating) }));

  return (
    <>
      <JsonLd data={websiteJsonLd()} />
      <div className="page home-hero">
        <Masthead active="home" />
        <Link className="vote-cta" href="/vote">
          <span className="vote-cta-star">&#9733;</span> VOTE NOW &mdash; PICK THE WINNER{" "}
          <span className="vote-cta-star">&#9733;</span>
          <span className="vote-cta-sub">blind pairs · one keypress · names hidden till you vote</span>
        </Link>
      </div>

      {/* The vote comes first: the booth sits directly under the masthead, everything that explains it follows. */}
      <div className="bench-band bench-band-home" data-testid="home-vote">
        <VoteBooth pair={pair} showControls tasks={tasks} activeTask={activeTask} top={boothTop} />
      </div>

      <p className="bench-caption">
        blind voting bench — names hidden until you vote.{" "}
        <Link href="/sandbox">browse runs freely (names visible) &rarr;</Link>
      </p>

      <div className="page home-body">
        {/* 1. What it is */}
        <section className="home-intro" data-testid="home-intro">
          <h1 className="hd as-title">WHAT IS BLENDERBENCH AI?</h1>
          <p>
            AI models get the same brief and a real Blender, and build the scene entirely through tool calls. You vote on
            blind pairs of what they made, and the votes become a ranking.
          </p>
          <div className="steps">
            <div className="step">
              <b>1</b>
              <span>Every model gets the same task and drives a real Blender through MCP.</span>
            </div>
            <div className="step">
              <b>2</b>
              <span>The finished scene is captured as renders, and as a 3D splat of the whole scene.</span>
            </div>
            <div className="step">
              <b>3</b>
              <span>You pick the better of two, names hidden. Bradley–Terry turns the votes into ratings.</span>
            </div>
          </div>
          <div className="stats-row">
            <span className="stat">
              <b>{facts.contestants}</b>
              <span>CONTESTANTS</span>
            </span>
            <span className="stat">
              <b>{facts.tasks}</b>
              <span>TASKS</span>
            </span>
            <span className="stat">
              <b>{facts.runs}</b>
              <span>RUNS</span>
            </span>
            <span className="stat">
              <b>{facts.votes}</b>
              <span>VOTES</span>
            </span>
          </div>
        </section>

        {/* 2. The top of the leaderboard */}
        <section className="lb-preview" data-testid="home-top">
          <div className="hd home-hd">TOP OF THE BENCH</div>
          <table>
            <tbody>
              <tr>
                <th>#</th>
                <th>CONTESTANT</th>
                <th className="r">RATING</th>
                <th className="r">VOTES</th>
                <th className="r">RUNS</th>
              </tr>
              {top.length === 0 ? (
                <tr>
                  <td colSpan={5}>no runs on disk — bench idle</td>
                </tr>
              ) : (
                top.map((row, i) => (
                  <tr key={row.contestant} className={i === 0 && !row.provisional ? "sel" : undefined}>
                    <td>{row.provisional ? "prov" : i + 1}</td>
                    <td>{contestantLabel(row.contestant)}</td>
                    <td className="r">{row.rating === null ? "—" : row.rating}</td>
                    <td className="r">{row.votes}</td>
                    <td className="r">{row.runs}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          <p className="home-more">
            <Link href="/leaderboard">Full leaderboard, with rating intervals &rarr;</Link>
          </p>
        </section>

        {/* 3. A splat or animated example */}
        {(splatExample || animatedExample) && (
          <section className="home-examples" data-testid="home-examples">
            <div className="hd home-hd">SEE WHAT THEY MAKE</div>
            <div className="ex-grid">
              {splatExample && (
                <ExampleCard
                  run={splatExample}
                  kind="splat"
                  title="Judged as a 3D splat"
                  blurb="The whole Blender scene, lighting and materials as rendered. Orbit or fly through it."
                  action="Open the scene"
                />
              )}
              {animatedExample && (
                <ExampleCard
                  run={animatedExample}
                  kind="animated"
                  title={animatedExample.variant ? "A model animates its own scene" : "Judged as animation"}
                  blurb={
                    animatedExample.variant
                      ? "Same model, its own finished scene, brought to life. Judged as video in its own pool."
                      : "Models animate from a brief, judged as video."
                  }
                  action="Watch the run"
                />
              )}
            </div>
            <p className="home-more">
              <Link href="/about">How splats and animated versions work &rarr;</Link>
            </p>
          </section>
        )}

      </div>

      <div className="page">
        <Roadmap />
        <SiteFooter />
      </div>
    </>
  );
}
