import { redirect } from "next/navigation";
import Masthead from "@/components/Masthead";
import { clip, pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import CompareView, {
  type TaskRef,
  type ContestantOption,
  type ContestantSlot,
  type SlotRun,
  type RandomScene,
} from "@/components/CompareView";
import { listRuns } from "@/lib/runsData";
import { listVotes, votesPerRun } from "@/lib/votesData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { buildStandings, rankByRating } from "@/lib/standings";
import { runArtifacts } from "@/lib/artifacts";
import { peekRunPosterLqip } from "@/lib/runPoster";
import { parseWho, compareHref, pickRandomSecond, pickRandomComparison } from "@/lib/compare";
import { contestantLabel } from "@/lib/contestantLabel";
import { getTask, listTasks, latestRunsByContestant, listTaskPromptVersions, loadBreakingTable } from "@/lib/tasksData";
import { taskKinds } from "@/lib/taskKinds";
import { referenceUrls, referenceImagePaths, referenceCredit, taskAssetUrl } from "@/lib/taskReferences";
import { tasksDir } from "@/lib/tasksData";
import fs from "node:fs";
import path from "node:path";
import type { ClipRunInfo, ClipTaskMeta } from "@/lib/clipData";
import type { ClipReference } from "@/lib/clipExport";
import type { BenchTask } from "@/lib/promptCompose";
import { parseViewChoice, taskDeliverable } from "@/lib/autoView";
import { clipSceneUrl } from "@/lib/sceneSource";
import { buildSceneEntries } from "@/lib/sceneEntries";

export const dynamic = "force-dynamic";
export async function generateMetadata({ searchParams }: { searchParams: Promise<{ task?: string | string[] }> }) {
  const raw = (await searchParams).task;
  const task = typeof raw === "string" ? getTask(raw) : null;
  return pageMetadata({
    title: task ? `Compare AI models on "${task.title}"` : "Compare AI models side by side",
    description: task
      ? clip(`AI models side by side on the same Blender brief, "${task.title}", names visible.`)
      : "Pick a Blender brief and put AI models side by side: renders, 3D scenes, cost and time.",
    path: task ? `/sandbox?task=${encodeURIComponent(task.id)}` : "/sandbox",
  });
}

export default async function Sandbox({
  searchParams,
}: {
  searchParams: Promise<{ task?: string; who?: string; a?: string; b?: string; framing?: string; zoom?: string; view?: string }>;
}) {
  const { task: rawTask, who: rawWho, a: rawA, b: rawB, framing: rawFraming, zoom: rawZoom, view } = await searchParams;
  const explicitView = parseViewChoice(view) ?? null; // carried through the canonicalizing redirects
  // ?framing=turntable reproduces the harness capture rig (full bbox, dist x3.2,
  // elevation 20deg) so an exported clip matches the run's own turn_NN.png frames.
  const clipFraming = rawFraming === "turntable" ? "turntable" : "subject";
  // ?zoom=1.5 opens the export dialog on a close-up instead of fit-to-panel.
  const parsedZoom = Number(rawZoom);
  const clipZoom = Number.isFinite(parsedZoom) && parsedZoom > 0 ? Math.min(parsedZoom, 6) : 1;
  const runs = listRuns();
  const votes = listVotes();
  const { rows } = buildStandings(runs, listRatingVotes(runs, votes));
  const rankMap = rankByRating(rows);
  const ratingMap = new Map(rows.map((r) => [r.contestant, r.rating]));
  const tally = votesPerRun(votes);

  // Legacy ?a=&b= run-id links: resolve to (task, contestants) and redirect to
  // the canonical scene-centric URL so old shares keep working. The first
  // resolvable pick pins the task; a pick on a different task is dropped (no
  // silent apples-vs-oranges) rather than mixing scenes.
  if (!rawTask && !rawWho && (rawA || rawB)) {
    const byId = new Map(runs.map((r) => [r.id, r]));
    const picks = [rawA, rawB]
      .map((id) => (id ? byId.get(id) : undefined))
      .filter((r): r is NonNullable<typeof r> => Boolean(r));
    if (picks.length) {
      const task = picks[0].task;
      const who: string[] = [];
      for (const p of picks) {
        if (p.task === task && !who.includes(p.contestant)) who.push(p.contestant);
      }
      redirect(compareHref(task, who, explicitView));
    }
  }

  // Pool of shuffle candidates (scenes with ≥2 contestants) — needed both for
  // the bare-URL pre-populate below and for the client RANDOMIZE button.
  const contestantsByTask = new Map<string, Set<string>>();
  for (const r of runs) {
    let set = contestantsByTask.get(r.task);
    if (!set) contestantsByTask.set(r.task, (set = new Set()));
    set.add(r.contestant);
  }
  const randomPool: RandomScene[] = Array.from(contestantsByTask, ([task, set]) => ({
    task,
    contestants: [...set],
  })).filter((p) => p.contestants.length >= 2);

  // Complete scene → contestants map (every scene, not just the ≥2 pool) so the
  // scene dropdown can flag which scenes have the whole current matchup.
  const sceneContestants: Record<string, string[]> = {};
  for (const [task, set] of contestantsByTask) sceneContestants[task] = [...set];

  // Bare /sandbox: land on a live comparison, not an empty picker — pick a
  // random scene and two random distinct models, canonicalizing the URL so the
  // result is shareable and RANDOMIZE keeps working from there.
  if (!rawTask && !rawWho && !rawA && !rawB) {
    const pick = pickRandomComparison(randomPool);
    if (pick) redirect(compareHref(pick.task, pick.who, explicitView));
  }

  // Scenes that actually have runs, newest-authored count first, with titles.
  const counts = new Map<string, number>();
  for (const r of runs) counts.set(r.task, (counts.get(r.task) ?? 0) + 1);
  const allTasks = listTasks();
  const titleById = new Map(allTasks.map((t) => [t.id, t.title]));
  const promptById = new Map(allTasks.map((t) => [t.id, t.prompt]));
  const kindsById = new Map(allTasks.map((t) => [t.id, taskKinds(t)]));
  const refsById = new Map(allTasks.map((t) => [t.id, referenceUrls(t)]));
  const defaultViewById = new Map(allTasks.map((t) => [t.id, t.defaultView]));
  const deliverableById = new Map(allTasks.map((t) => [t.id, taskDeliverable(t)]));
  const tasks: TaskRef[] = Array.from(counts, ([id, count]) => ({
    id,
    title: titleById.get(id) ?? id,
    count,
    kinds: kindsById.get(id) ?? [],
    references: refsById.get(id) ?? [],
    defaultView: defaultViewById.get(id) ?? "3d",
    deliverable: deliverableById.get(id) ?? "scene",
  })).sort((x, y) => y.count - x.count || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));

  const selectedTask = rawTask && counts.has(rawTask) ? rawTask : null;

  // Comparison-export index: the newest run with a GLB or final render
  // per (contestant, task), with the stats a clip shows. `runs` is newest-first,
  // so the first entry seen for a key is the one to keep. The export dialog reads
  // this to build single or batch clips for whichever two models are selected.
  const clipSeen = new Set<string>();
  const clipIndex: ClipRunInfo[] = [];
  for (const r of runs) {
    if (!r.hasGlb && !r.renderFiles.length) continue;
    const key = `${r.contestant}\u0000${r.task}`;
    if (clipSeen.has(key)) continue;
    clipSeen.add(key);
    const art = runArtifacts(r, { deliverable: deliverableById.get(r.task) });
    clipIndex.push({
      repaired: Boolean(r.repair),
      task: r.task,
      contestant: r.contestant,
      label: contestantLabel(r.contestant),
      // Clips render GLBs only (never the splat): RAW for a glb task, a legacy scene run keeps its bake (clipSceneUrl).
      glbSrc: clipSceneUrl(deliverableById.get(r.task), art.glbSrc, art.previewGlbSrc),
      renderUrl: art.renderUrl,
      videoSrc: art.videoSrc,
      cost: r.costUsd,
      toolCalls: r.toolCalls,
      done: r.doneDeclared,
      rating: ratingMap.get(r.contestant) ?? null,
      cameraSource: r.cameraSource,
    });
  }
  const clipTaskIds = new Set(clipIndex.map((c) => c.task));
  const clipTasks: ClipTaskMeta[] = [...clipTaskIds].map((id) => ({
    id,
    title: titleById.get(id) ?? id,
    prompt: promptById.get(id) ?? "",
    reference: clipReferenceFor(allTasks.find((t) => t.id === id)),
  }));

  let options: ContestantOption[] = [];
  let slots: ContestantSlot[] = [];
  // The URL-driven selection (parsed + filtered to this scene) BEFORE the
  // single-slot auto-fill below. This — not the slots, which include the
  // ephemeral auto-fill — is what scene switching carries forward, so an
  // auto-filled companion re-rolls per scene instead of getting pinned.
  let pinnedWho: string[] = [];

  if (selectedTask) {
    const groups = latestRunsByContestant(selectedTask);
    const groupBySlug = new Map(groups.map((g) => [g.contestant, g]));
    options = groups.map((g) => ({
      slug: g.contestant,
      label: contestantLabel(g.contestant),
      runCount: g.runs.length,
    }));

    const who = parseWho(rawWho)
      .filter((slug) => groupBySlug.has(slug))
      .slice(0, 4);
    pinnedWho = who.slice();

    // Land on a two-up comparison: when exactly one contestant is selected (deep
    // link, or after picking the first), fill the second slot with a random
    // different contestant that ran this scene. Not written to the URL, so the
    // slot stays swappable and an explicit pick (which makes who.length ≥ 2) is
    // never clobbered.
    if (who.length === 1) {
      const second = pickRandomSecond(
        who[0],
        groups.map((g) => g.contestant),
      );
      if (second) who.push(second);
    }

    slots = who.map((slug) => {
      const g = groupBySlug.get(slug)!;
      const label = contestantLabel(slug);
      const runs: SlotRun[] = g.runs.map((run) => {
        const t = tally.get(run.id) ?? { w: 0, l: 0, t: 0 };
        return {
          id: run.id,
          round: run.round,
          artifacts: { ...runArtifacts(run, { deliverable: deliverableById.get(run.task) }), label, posterLqip: peekRunPosterLqip(run) },
          wlt: { w: t.w, l: t.l, t: t.t },
          done: run.doneDeclared,
          cost: run.costUsd,
          durationS: run.durationS,
          toolCalls: run.toolCalls,
          promptVersion: run.promptVersionRecorded,
          mode: run.mode,
        };
      });
      // Default to the newest run that actually has artifacts to show.
      const withArtifacts = g.runs.findIndex((r) => r.hasGlb || r.renderFiles.length > 0);
      return {
        slug,
        label,
        rank: rankMap.get(slug) ?? null,
        rating: ratingMap.get(slug) ?? null,
        defaultIndex: Math.max(0, withArtifacts),
        runs,
      };
    });
  }

  return (
    <>
      <div className="page">
        <Masthead active="sandbox" />
        <h1 className="sr-only">Compare AI models side by side in Blender</h1>
      </div>

      <div className="bench-band">
        <div className="b4">
          <div className="b4-app">
            <div className="b4-hdr">
              <span className="b4-drop" aria-hidden="true">&#9662;</span>
              <span className="menu" aria-hidden="true">
                <span>File</span>
                <span>Sandbox</span>
                <span>Help</span>
              </span>
              <span className="b4-drop" aria-hidden="true">Sandbox &#9662;</span>
              <span className="right">one scene — many models, names visible</span>
            </div>
            <div className="gal-crumb">
              //sandbox/{selectedTask ? `${selectedTask}/` : ""}
            </div>
            <div className="bench" style={{ padding: 8 }}>
              <CompareView
                tasks={tasks}
                selectedTask={selectedTask}
                options={options}
                slots={slots}
                pinnedWho={pinnedWho}
                randomPool={randomPool}
                sceneContestants={sceneContestants}
                scenes={buildSceneEntries(runs, allTasks)}
                promptVersions={selectedTask ? listTaskPromptVersions(selectedTask) : []}
                promptBreaking={selectedTask ? (loadBreakingTable()[selectedTask] ?? []) : []}
                clipTasks={clipTasks}
                clipIndex={clipIndex}
                clipFraming={clipFraming}
                clipZoom={clipZoom}
                initialViewMode={parseViewChoice(view) ?? "auto"}
              />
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

/** A task's first reference image for clip exports, with its SOURCES.md credit. */
function clipReferenceFor(task: BenchTask | undefined): ClipReference | null {
  const rel = task ? referenceImagePaths(task)[0] : undefined;
  if (!task || !rel) return null;
  let credit: string | null = null;
  try {
    credit = referenceCredit(fs.readFileSync(path.join(tasksDir(), path.dirname(rel), "SOURCES.md"), "utf-8"), rel);
  } catch {
    credit = null;
  }
  return { url: taskAssetUrl(task.id, rel), credit };
}
