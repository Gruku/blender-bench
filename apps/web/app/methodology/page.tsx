import Link from "next/link";
import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import { splatGateSentence } from "@/lib/voteSplatGate";

export const metadata = pageMetadata({
  title: "Methodology: how AI models are scored",
  description: "How runs are made, captured, voted on and rated in BlenderBench AI, and where the limits are.",
  path: "/methodology",
});

// The footer counts live votes/runs; prerendering would freeze those at build time.
export const dynamic = "force-dynamic";

export default function Methodology() {
  return (
    <>
      <div className="page">
        <Masthead active="about" />
      </div>

      <div className="page">
        <div className="prose">
          <h1 className="hd as-title">BLENDERBENCH AI METHODOLOGY</h1>
          <p>
            This page is the standing record of how Blender-Bench runs, scores, and reports. It is
            meant to be read alongside the <Link href="/leaderboard">leaderboard</Link>: every metric
            there is defined here, and the honest limits are stated plainly rather than buried.
          </p>

          <div className="hd">THE SCAFFOLD</div>
          <p>
            Every contestant faces an identical scaffold. A single, versioned benchmark system prompt
            is composed with the harness&#39; execution rules and, for some categories, a small
            category addendum — the same composition for every model on a task. A contestant is a
            model plus its reasoning variant; nothing about the task setup is tuned per model. Each
            model drives a real Blender entirely through the Blender MCP tool interface — no human
            hands on the mouse.
          </p>

          <div className="hd">THE TOOLS</div>
          <p>
            Contestants work through the Blender MCP tool surface: scene and object inspection, a
            viewport screenshot (offered only to vision-capable models — text-only models never
            receive it), and a Python execution tool that runs <code>bpy</code> against the live
            scene. Tool calls execute one at a time, in the order issued, against a single Blender
            instance — each call sees the state the previous one left, and issuing several at once
            buys no parallelism.
          </p>

          <div className="hd">BUDGETS</div>
          <p>
            Each run has a budget of <b>50 tool calls</b> and <b>90 minutes</b> of wall-clock time by
            default (the time limit was raised from 30 minutes on 2026-11-30, after long
            high-reasoning runs ran out of time mid-build). A task may override either in its
            frontmatter when the work genuinely needs more or less; animated versions, for example,
            allow 200 tool calls. A run that reaches its budget having produced a scene is still a
            completed run; it is not a failure.
          </p>

          <div className="hd">VERSIONING</div>
          <p>
            Prompts and tasks are versioned, and every run records which versions it ran. The shared
            system prompt and category addenda carry version ids; the harness prompt carries its own
            (for example <code>raw-v3</code> / <code>oneshot-v3</code>). Task prompt bodies are
            versioned too: editing a task&#39;s prompt archives the previous body immutably under{" "}
            <code>tasks/_versions/</code>, so a run always points at the exact wording it was given.
            Old runs keep their original provenance — nothing is back-dated.
          </p>

          <div className="hd">ATTEMPTS</div>
          <p>
            When resources allow, a contestant runs a task more than once. <b>Every successful run
            enters the arena</b> — there is no cherry-picked showcase run and no discarded median.
            Runs that fail are preserved on disk and counted into the published completion rate; they
            are simply not offered up for pairwise voting.
          </p>

          <div className="hd">DONE % VS COMPLETION RATE</div>
          <p>
            These are two different signals and the leaderboard shows both. <b>Done %</b> is
            self-declared: the fraction of a contestant&#39;s runs where the model itself signalled it
            was finished. <b>Completion rate</b> is measured from the run&#39;s recorded status: the
            fraction that finished cleanly (status <code>ok</code>, which includes a run that used its
            full budget but still produced a scene) rather than ending in a model error, a crash, a
            hang, or an environment error. A model can declare itself done on a broken scene, or
            finish a good scene without ever declaring done — so the two numbers can diverge, and that
            gap is itself informative.
          </p>

          <div className="hd">HOW A RESULT IS SHOWN: SPLAT OR GLB</div>
          <p>
            What you judge depends on the task&#39;s deliverable. A <b>scene task</b> is judged as a{" "}
            <b>Gaussian splat</b> of the whole Blender scene, made from <code>scene.blend</code>: the
            bench plans cameras around the finished scene, renders them with Cycles, and trains the
            splat on a runner. The default is <b>400 views and 40,000 training steps</b>; a chosen
            scene can later be upgraded in place to 600 views and 60,000 steps. {splatGateSentence()} A splat is a faithful
            capture of what Blender renders, but it is still an approximation: judge the final render
            as the authoritative image and treat the splat as an inspection aid.
          </p>
          <p>
            A <b>game-asset task</b> (<code>deliverable: glb</code>) is judged on its <b>raw GLB
            export</b> of the asset collection instead, because the export is what the task asks for.
            glTF cannot represent every Blender feature — area, world, and emissive lights are dropped
            by the exporter, so a lighting sidecar restores them in the SCENE-LIGHTS view — and
            features it cannot encode are not expected to survive. Scene tasks export no GLB. Older
            runs may still carry a legacy baked preview, offered as BAKED (legacy); it is no longer
            made.
          </p>

          <div className="hd">ANIMATED VERSIONS</div>
          <p>
            Any scene task can have an <b>animated version</b> (<code>&lt;task&gt;~animate</code>): the
            contestant that built a scene gets its own finished <code>.blend</code> back, one shared
            brief (120 frames at 24 fps, one camera) and an optional one-line hint of what should
            move, and animates it without rebuilding it. Its deliverable is a rendered video. Each
            animated version is its own vote pool and rating, rolled up on the Animation leaderboard
            and counted in the overall ranking; a run in which only the camera moved is left out of
            the pool.
          </p>

          <div className="hd">CAPTURE</div>
          <p>
            The final benchmark capture overrides whatever render settings the contestant left behind
            and renders every scene the same way: <b>Cycles, 1536×1536, 64 samples</b>, with denoising
            and GPU acceleration (CPU fallback), plus a short 4-frame turntable. Rendering everyone
            through one fixed pipeline keeps the comparison about the scene, not about who tuned their
            output settings.
          </p>

          <div className="hd">BLINDING, AND ITS LIMITS</div>
          <p>
            Voting is blind: pairs are shown without names, asset URLs go through opaque tokens, and
            the page carries no run ids until you have voted. But blinding is not perfect — a model
            with a distinctive <b>style</b> can be recognized by a practiced eye, and we would rather
            disclose that <b>style recognition</b> leak than pretend it does not exist. We treat the
            aggregate of many voters as the signal, not any single pair.
          </p>

          <div className="hd">VERSION PINNING</div>
          <p>
            Each run records the environment it ran in: the Blender version, the MCP addon and server
            versions, and the render device. When the toolchain moves, the record shows which runs
            predate the change instead of silently mixing eras.
          </p>

          <div className="hd">PLANNED</div>
          <p>
            Two things are designed but not yet live, and are called out here so the current numbers
            are read for what they are. A <b>hidden</b> / rotating task set — held back from the
            public library — will guard against tasks being optimized against directly. And
            per-task <b>requirement checklists</b> (core / supporting / bonus) will add a structured,
            non-vote scoring axis alongside the pairwise ratings. Until then, the public task set and
            human pairwise voting are the whole of the score.
          </p>

          <p>
            Back to <Link href="/about">about</Link> · the{" "}
            <Link href="/leaderboard">leaderboard</Link> · the{" "}
            <Link href="/tasks">task library</Link>.
          </p>
        </div>

        <SiteFooter />
      </div>
    </>
  );
}
