import Link from "next/link";
import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import { GITHUB_URL } from "@/lib/links";
import { siteFacts } from "@/lib/siteFacts";
import { splatGateSentence } from "@/lib/voteSplatGate";

export const metadata = pageMetadata({
  title: "About the benchmark",
  description: "What BlenderBench AI measures, how models drive Blender through MCP, and how human votes become a ranking.",
  path: "/about",
});

// The footer counts live votes/runs; prerendering would freeze those at build time.
export const dynamic = "force-dynamic";

export default function About() {
  const facts = siteFacts();
  const sceneTasks = facts.tasks - facts.glbTasks;
  return (
    <>
      <div className="page">
        <Masthead active="about" />
      </div>

      <div className="page">
        <div className="prose">
          <h1 className="hd as-title">WHAT IS BLENDERBENCH AI?</h1>
          <p>
            <b>Blender-Bench</b> benchmarks LLMs — and the harnesses that drive them — at using
            Blender through the Blender MCP tool interface. Each contestant gets a task and a real
            Blender, and has to build the scene entirely through tool calls: no human hands on the
            mouse.
          </p>
          <p>
            Runs are scored by <b>pairwise human voting</b>. You compare two results of the same
            task (renders, a 3D splat, or a video) and pick the better one; a Bradley&ndash;Terry model turns those votes into the
            ranking on the <Link href="/leaderboard">leaderboard</Link>.
          </p>

          <div className="stats-row about-stats" data-testid="about-stats">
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

          <div className="hd">WHY THIS EXISTS</div>
          <p>
            The project was inspired by <a href="https://minebench.ai/">MineBench</a>, which has
            always fascinated the author as someone who has worked in 3D for quite some time.
            We&#39;ve reached the point where models are advanced enough to finally do meaningful
            work in 3D.
          </p>
          <p>
            Understanding 3D is an important capability for AI, especially on the way to world
            models, AGI, and embodied AI. It comes down to recognizing relationships between
            objects in space, predicting how they would interact with one another, and developing a
            sense of visual beauty and composition.
          </p>
          <p>
            The first wave of Blender-Bench is <b>creative tasks</b> — detailed prompts describing
            a scene. A second wave will target real-world Blender workflows and everyday 3D work:
            rigging, retopology, animation. Some parts, like retopology, may be a little overkill —
            but they&#39;re an interesting way to observe how models approach problem-solving.
            This is only the beginning.
          </p>

          <div className="hd">HOW IT WORKS</div>
          <div className="steps">
            <div className="step">
              <b>1</b>
              <span>LLMs drive a real Blender through MCP tool calls — no human hands.</span>
            </div>
            <div className="step">
              <b>2</b>
              <span>Every run gets standardized renders + the model&#39;s own hero shot, and every scene run also gets a 3D splat.</span>
            </div>
            <div className="step">
              <b>3</b>
              <span>You vote on blind pairs; Bradley&ndash;Terry turns votes into the ranking.</span>
            </div>
          </div>

          <p>
            For the full picture — budgets, prompt and task versioning, how Done % differs from the
            completion rate, and the honest limits of blind voting — read the{" "}
            <Link href="/methodology">methodology</Link>.
          </p>

          <div className="hd">HOW A SCENE IS JUDGED: GAUSSIAN SPLATS</div>
          <p>
            A Blender scene is more than its mesh. The lighting, the materials and the world are what
            you see in a render, and an exported mesh loses much of that. So scene tasks are judged as
            a <b>Gaussian splat</b>: a 3D capture of the <i>whole Blender scene as Blender renders it</i>,
            which you can orbit and fly through in the browser. What you vote on is what the model
            actually built.
          </p>
          <p>
            The bench makes the splat itself. It plans cameras that cover the finished scene, renders
            those views in Blender, and trains the splat from them on the runner machines (never in
            your browser). The default is 400 views and 40,000 training steps; a scene can later be
            upgraded in place with more views and more steps. The sky is a separate image behind the
            splat. {splatGateSentence()}
          </p>
          <p>
            <b>{facts.glbTasks}</b> of the {facts.tasks} tasks are the exception: their deliverable is a
            game-ready asset, so they are judged on the exported GLB itself (the raw export, not a
            baked copy), because the export is what the task asks for. The other{" "}
            <b>{sceneTasks}</b> are judged as scenes.{" "}
            {facts.splatRuns > 0 ? (
              <>
                <b>{facts.splatRuns}</b> of the {facts.runs} recorded runs have a splat today.
              </>
            ) : (
              "Splats are being generated for the recorded runs."
            )}
          </p>

          <div className="hd">TASKS</div>
          <p>
            Every contestant works from an authored prompt. Browse them in the{" "}
            <Link href="/tasks">task library</Link> — each task shows its prompt in a Blender Text
            Editor and lists the runs recorded against it. Browse results in the{" "}
            <Link href="/gallery">gallery</Link> or read individual transcripts in the{" "}
            <Link href="/runs">run log</Link>.
          </p>
          <p>
            Prompts are versioned. When a change alters the question being asked, older runs are never
            paired against newer ones; when it only clarifies, they stay comparable. The{" "}
            <Link href="/methodology">methodology</Link> has the rules.
          </p>

          <div className="hd">TASK EXTENSIONS: ANIMATED VERSIONS</div>
          <p>
            Building a scene is one skill; carrying on from it is another. Any scene task can have an{" "}
            <b>animated version</b>: the model that built a scene gets its own finished{" "}
            <code>.blend</code> back, plus one shared brief, and is asked to bring it to life without
            rebuilding it. It starts from its own work, so what you judge is how well a model builds on
            what it made.
          </p>
          <p>
            Animated versions are judged as <b>video</b>, in their own vote pool, with their own rating
            on the <Link href="/leaderboard?scope=animation">Animation leaderboard</Link> (they also
            count in the overall ranking). Motion that is only a camera move does not enter the pool.
            {facts.animatedVersionRuns > 0 ? (
              <>
                {" "}
                So far there are <b>{facts.animatedVersionRuns}</b> animated-version{" "}
                {facts.animatedVersionRuns === 1 ? "run" : "runs"} across{" "}
                <b>{facts.animatedVersionTasks}</b> {facts.animatedVersionTasks === 1 ? "scene" : "scenes"}.
              </>
            ) : (
              " The first animated versions have not been recorded yet."
            )}{" "}
            Native animation tasks ({facts.animatedTasks} today) sit on the same board.
          </p>
          <p>
            Two views show how models progress. The leaderboard&#39;s model chart can plot each
            model&#39;s rating against the day it first ran on the bench, so newer generations can be
            compared with older ones. And a <i>Building vs animating</i> table compares a model&#39;s
            rank on scenes with its rank on animating its own scenes. Ratings carry a 90% interval, so
            a close call reads as a close call.
          </p>

          <div className="hd">WHAT&#39;S NEXT</div>
          <p>
            More is coming: a <b>Second Wave</b> task suite for real production skills
            (retopology, UV texturing, rigging, rig animation, scene cleanup); <b>4D splats</b>,
            which would let animated versions be judged as moving 3D rather than video;{" "}
            <b>3D Bench</b>, a
            sibling benchmark for three.js and p5.js scene generation; and <b>BYOK</b> —
            bring-your-own-key runs so you can put a model through the bench yourself. All still in
            the works; see the roadmap on the <Link href="/">home page</Link>.
          </p>

          <div className="hd">SITE STATISTICS</div>
          <p>
            We count page views and approximate visits to understand site traffic.
            This uses a temporary visit ID in this browser tab, with no analytics
            cookies, IP addresses, query strings or full referrer URLs in our statistics.
            Referrer hostnames tell us where visits came from. Records are retained
            for 90 days. Do Not Track and Global Privacy Control disable this collection.
            Voting uses its own session cookie, separately from these statistics.
          </p>

          <div className="hd">CREDITS</div>
          <p>
            Built on <a href="https://www.blender.org">Blender</a> + Blender MCP. <a href={GITHUB_URL}>Source on GitHub</a>
            . The leaderboard, gallery, run log, and vote booth all read live benchmark runs and
            votes.
          </p>
        </div>

        <SiteFooter />
      </div>
    </>
  );
}
