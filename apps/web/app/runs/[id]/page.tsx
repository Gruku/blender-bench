import { Suspense, type ReactNode } from "react";
import Link from "next/link";
import { sceneLoadPlan } from "@/lib/sceneLoadPlan";
import { yieldToFlush } from "@/lib/yieldToFlush";
import { notFound, permanentRedirect } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import { getRunSummary, listRuns, readRunTranscript, readSystemPrompt, variantSources, type RunSummary, type TranscriptEvent } from "@/lib/runsData";
import { SOURCE_STATE_CHIP, variantRunsBySource } from "@/lib/variantRuns";
import { AnimatedFromCard, AnimatedVersions } from "@/components/AnimatedRunLinks";
import { taskIdLabel } from "@/lib/taskVariants";
import { votesPerRun } from "@/lib/votesData";
import { runArtifacts } from "@/lib/artifacts";
import { videoDownloads } from "@/lib/runDownloads";
import VideoDownloadLinks from "@/components/VideoDownloadLinks";
import { contestantLabel } from "@/lib/contestantLabel";
import { modelHref } from "@/lib/modelPage";
import { formatStampDate, retiredRunPath, runShortLabel } from "@/lib/runLabel";
import { compareHref } from "@/lib/compare";
import RunSlotStage from "@/components/RunSlotStage";
import { getTask } from "@/lib/tasksData";
import { isAnimatedTask } from "@/lib/taskKinds";
import AnimatedTaskIcon from "@/components/AnimatedTaskIcon";
import { autoUsesSplat, autoUsesVideo, parseViewChoice, taskDeliverable } from "@/lib/autoView";
import { imageUrl, posterSrcSet } from "@/lib/imageUrl";
import { breadcrumbJsonLd, clip, pageMetadata } from "@/lib/seo";
import JsonLd from "@/components/JsonLd";
import { peekRunPosterLqip } from "@/lib/runPoster";
import { runnerEnabled } from "@/lib/runnerProxy";
import { selectedSceneUrl } from "@/lib/sceneSource";
import StatTiles from "@/components/StatTiles";
import SplatShare from "@/components/SplatShare";
import FullTranscriptInspector from "@/components/FullTranscriptInspector";
import SystemPromptPanel from "@/components/SystemPromptPanel";
import { TranscriptBlockView } from "@/components/TranscriptBlocks";
import { capBlock, windowItems, type DisplayBlock } from "@/lib/transcriptDisplay";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const run = getRunSummary((await params).id);
  if (!run) return {};
  const who = contestantLabel(run.contestant);
  const what = getTask(run.task)?.title ?? taskIdLabel(run.task);
  const facts = [
    run.costUsd === null ? null : `$${run.costUsd.toFixed(2)}`,
    run.toolCalls === null ? null : `${run.toolCalls} tool calls`,
    run.durationS === null ? null : `${Math.round(run.durationS / 60)} min`,
  ].filter(Boolean).join(", ");
  return pageMetadata({
    title: `${what} by ${who}`,
    description: clip(`${who} built "${what}" in Blender by itself${facts ? ` (${facts})` : ""}. See the renders, the 3D scene and the full transcript.`),
    path: `/runs/${encodeURIComponent(run.id)}`,
    image: run.heroBlank ? null : imageUrl(runArtifacts(run).frames[0], 1280),
  });
}

type Line = { ts: string; tag: string; body: ReactNode; cls: string };

/** hh:mm:ss → mm:ss-ish short stamp; falls back to the raw string. */
function shortTs(ts: string): string {
  const t = ts.match(/T(\d{2}):(\d{2}):(\d{2})/);
  return t ? `${t[2]}:${t[3]}` : "";
}

// The run page streams this log as HTML, so it is bounded: a window of events,
// a character budget for expanded block text, and the full call inspector below
// for everything else.
const CRT_HEAD = 80;
const CRT_TAIL = 120;
const CRT_CHAR_BUDGET = 400_000;
const OVER_BUDGET_CAP = 1_500;
const CUT_HINT = "the full call inspector below has everything";

/** Whether an event produces a CRT line at all (mirrors renderLine's null cases). */
function showsLine(ev: TranscriptEvent): boolean {
  return ev.type === "assistant" ? Boolean(ev.text) : ["tool_call", "tool_result", "image", "status"].includes(ev.type);
}

function fitBlocks(blocks: DisplayBlock[], budget: { left: number }): DisplayBlock[] {
  return blocks.map((block) => {
    if (budget.left > 0) {
      budget.left -= block.text.length;
      return block;
    }
    const capped = capBlock(block.text, OVER_BUDGET_CAP);
    return capped.cut > 0 ? { ...block, text: capped.text, cut: (block.cut ?? 0) + capped.cut } : block;
  });
}

function BlockList({ blocks }: { blocks: DisplayBlock[] }) {
  return (
    <>
      {blocks.map((block, i) => <TranscriptBlockView key={i} block={block} cutHint={CUT_HINT} />)}
    </>
  );
}

function renderLine(ev: TranscriptEvent, budget: { left: number }): Line | null {
  const ts = shortTs(ev.ts);
  switch (ev.type) {
    case "tool_call":
      return {
        ts, tag: ">>", cls: "",
        body: (
          <>
            <span className="tb-name">{ev.name ?? "tool"}</span>
            {ev.blocks?.length ? <BlockList blocks={fitBlocks(ev.blocks, budget)} /> : null}
          </>
        ),
      };
    case "tool_result": {
      const blocks = ev.blocks ?? [];
      return {
        ts, tag: "<<", cls: ev.isError ? "fail" : "dim",
        body: (
          <>
            {ev.status && <span className={ev.isError ? "tb-status tb-status-error" : "tb-status"}>{ev.status}</span>}
            {blocks.length
              ? <BlockList blocks={fitBlocks(blocks, budget)} />
              : !ev.status && "(no output)"}
          </>
        ),
      };
    }
    case "assistant":
      return ev.text
        ? {
            ts, tag: "ai>", cls: "bright",
            body: <BlockList blocks={fitBlocks([{ kind: "text", text: ev.text, cut: ev.textCut }], budget)} />,
          }
        : null;
    case "image":
      return { ts, tag: "img", cls: "dim", body: `image delivered — ${ev.tool ?? "screenshot"}` };
    case "status":
      return {
        ts,
        tag: "--",
        cls: "err",
        body: `status: ${ev.status ?? "?"}${ev.doneDeclared ? " · DONE declared" : ""}`,
      };
    default:
      return null;
  }
}

function num(v: number | null): string {
  return v === null ? "—" : String(v);
}

/** ISO-8601 archive stamp → YYYY-MM-DD, or "" when unparseable. */
function archivedDate(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

async function TranscriptBlock({ summary, label, animated }: { summary: RunSummary; label: string; animated: boolean }) {
  await yieldToFlush();
  const tx = readRunTranscript(summary.id);
  if (!tx) return null;
  const run = { ...summary, ...tx };
  // Read the prompt separately from the CRT line stream: this call resolves WHY
  // the text is missing when it is (withheld vs never recorded), which the
  // parsed transcript alone cannot distinguish.
  const systemPrompt = readSystemPrompt(run.id);
  const firstUser = run.transcript.find((e) => e.type === "user");
  const rest = run.transcript.filter((e) => e !== firstUser);
  const shown = windowItems(rest.filter(showsLine), CRT_HEAD, CRT_TAIL);
  const budget = { left: CRT_CHAR_BUDGET };
  const toLines = (events: TranscriptEvent[]) =>
    events.map((ev) => renderLine(ev, budget)).filter((l): l is Line => l !== null);
  const headLines = toLines(shown.head);
  const tailLines = toLines(shown.tail);
  const renderRow = (line: Line, key: string) => (
    <div key={key} className={line.cls ? `ng-line ${line.cls}` : "ng-line"}>
      <span className="t">{line.ts}</span>
      <span className="k">{line.tag}</span>
      <span className="m">{line.body}</span>
    </div>
  );
  return (
    <>
        {/* Block 2 — Era B CRT transcript */}
      <div className="ng">
        <div className="ng-frame">
          <div className="ng-title">
            B-BENCH — TRANSCRIPT <span className="id">{label} · r{run.round} · {formatStampDate(run.stamp)}</span>
          </div>
          <div className="ng-body">
            <div className="ng-crt">
              <div className="hd">
                RUN LOG — {run.task}<AnimatedTaskIcon animated={animated} /> · {label} · r{run.round} · {run.status}
              </div>
              {/* The control precedes the log: what the model was told, then
                  what it did. Always rendered — the chips are the point even
                  when the text itself is unavailable. */}
              <SystemPromptPanel
                state={systemPrompt.state}
                text={systemPrompt.text}
                provenance={run}
              />
              <div className="ng-log">
                <div className="ng-line task">
                  <span className="t"></span>
                  <span className="k">--</span>
                  <span className="m">
                    TASK <Link href={`/tasks/${run.task}`}>{run.task}</Link><AnimatedTaskIcon animated={animated} />
                    {firstUser?.text ? `: ${firstUser.text}` : ""}
                  </span>
                </div>
                {headLines.map((line, i) => renderRow(line, `h${i}`))}
                {shown.omitted > 0 && (
                  <div className="ng-line dim">
                    <span className="t"></span>
                    <span className="k">..</span>
                    <span className="m">
                      {shown.omitted} events not shown here (first {CRT_HEAD} and last {CRT_TAIL} are). The full call
                      inspector below lists every call.
                    </span>
                  </div>
                )}
                {tailLines.map((line, i) => renderRow(line, `t${i}`))}
                <div className="ng-line">
                  <span className="t"></span>
                  <span className="k">&gt;</span>
                  <span className="m">
                    <span className="cur"></span>
                  </span>
                </div>
              </div>
            </div>
          </div>
          <div className="ng-foot">
            <Link href="/leaderboard">F1 RANKS</Link>
            <Link href="/gallery">F2 GALLERY</Link>
            <Link href="/runs">F3 RUNS</Link>
            <Link href="/vote">F9 VOTE</Link>
            <Link href="/">ESC QUIT</Link>
          </div>
        </div>
      </div>

    </>
  );
}

export default async function RunDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ view?: string }> }) {
  const { id } = await params;
  const { view } = await searchParams;
  // First paint needs only the summary. The transcript (up to tens of MB) is read in
  // a Suspense child below so the 3D viewer's shell streams before it finishes.
  const run = getRunSummary(id);
  if (!run) {
    const taskPage = retiredRunPath(id, (task) => !!getTask(task));
    if (taskPage) permanentRedirect(taskPage);
    notFound();
  }
  const tally = votesPerRun().get(run.id) ?? { w: 0, l: 0, t: 0 };
  const label = contestantLabel(run.contestant);
  const task = getTask(run.task);
  const animated = isAnimatedTask(task);
  const deliverable = taskDeliverable(task);
  const artifacts = {
    ...runArtifacts(run, { watchSplat: runnerEnabled() && deliverable === "scene", deliverable }),
    label,
    posterLqip: peekRunPosterLqip(run), // cold cache: no LQIP this once, encoded in the background; SSR never waits for a PNG decode
  };
  const splatShare = runnerEnabled() && !!artifacts.splatSrc;
  const downloads = videoDownloads(run.id, {
    video: artifacts.videoSrc, videoMp4: artifacts.videoMp4Src, orbit: artifacts.orbitVideoSrc, orbitMp4: artifacts.orbitVideoMp4Src,
  });
  // An animated version points back at the scene it was made from; a normal run lists the animations made from it.
  const origin = run.variant ? variantSources([run]).get(run.id) ?? null : null;
  const animatedVersions = run.variant ? [] : (variantRunsBySource(listRuns()).get(run.id) ?? []);
  // The SPLAT poster is the first thing on screen: preload its WebP (srcset) while the page JS loads.
  const posterPreload = (autoUsesSplat(deliverable, [artifacts]) && !autoUsesVideo([artifacts]) && !view) || parseViewChoice(view) === "splat" ? posterSrcSet(artifacts.frames[0]) : null;
  // Start the tiny proxy download while the page JS still loads, so the viewer can
  // show something the moment it mounts (same URL the viewer's plan fetches first).
  const first = sceneLoadPlan(artifacts.glbSrc ? selectedSceneUrl(artifacts.glbSrc, artifacts.previewGlbSrc, artifacts.preferredSource ?? "raw") : "")[0];
  // A splat-first page puts the poster first: the GLB proxy would compete with it for the same bandwidth.
  const proxyPreload = first?.kind === "proxy" && !posterPreload ? first.url : null;

  return (
    <>
      <JsonLd data={breadcrumbJsonLd([...(task ? [{ name: task.title, path: `/tasks/${run.task}` }] : []), { name: label, path: `/runs/${run.id}` }])} />
      <div className="page">
        <Masthead active="runs" />
      </div>

      {run.archived && (
        <div className="sec">
          <div className="archive-banner">
            <span className="archive-badge">ARCHIVED</span>
            <span>
              Retired from the leaderboard and voting — {run.archived.reason}
              {archivedDate(run.archived.at) ? ` · ${archivedDate(run.archived.at)}` : ""}. Preserved
              here for reference only.
            </span>
          </div>
        </div>
      )}

      {proxyPreload && <link rel="preload" as="fetch" href={proxyPreload} crossOrigin="anonymous" />}
      {posterPreload?.srcSet && artifacts.splatSrc && (
        <link rel="preload" as="image" href={posterPreload.src} imageSrcSet={posterPreload.srcSet} imageSizes="(max-width: 700px) 100vw, 60vw" fetchPriority="high" />
      )}
      <div className="sec stack">
        {/* Block 1 — Era A 3D + 2D windows (mode bar) + metrics */}
        <div className="bench-wrap" style={{ margin: 0 }}>
          <div className="scrollx">
            <div style={{ minWidth: 320 }}>
              <h1 className="run-detail-model"><Link href={modelHref(run.contestant)} title="Every run of this model">{label}</Link></h1>
              <div className="run-detail-task">
                Task: <Link href={`/tasks/${run.task}`}>{taskIdLabel(run.task)}</Link><AnimatedTaskIcon animated={animated} />
                {!run.variant && (
                  <>
                    <span style={{ margin: "0 6px" }}>·</span>
                    <Link href={compareHref(run.task, [run.contestant])}>compare this model on this scene &rarr;</Link>
                  </>
                )}
                {/* The links between a scene and its animations sit up here, above the (tall) video and still. */}
                {run.variant && (
                  <>
                    <span style={{ margin: "0 6px" }}>·</span>
                    {origin?.source ? (
                      <Link href={`/runs/${origin.source.id}`} data-testid="animated-from-top">animated from its scene, {runShortLabel(origin.source)} &rarr;</Link>
                    ) : (
                      <a href="#animated-from" data-testid="animated-from-top">animated from a scene that is no longer listed &darr;</a>
                    )}
                    {origin && SOURCE_STATE_CHIP[origin.state] && <> <span className="kind-chip" title={SOURCE_STATE_CHIP[origin.state]!.title}>{SOURCE_STATE_CHIP[origin.state]!.label}</span></>}
                    {run.noMotion === true && <> <span className="kind-chip" title="Nothing but the camera moved, so this run is not offered for voting.">NO MOTION · NOT VOTED ON</span></>}
                  </>
                )}
                {animatedVersions.length > 0 && (
                  <>
                    <span style={{ margin: "0 6px" }}>·</span>
                    <a href="#animated-versions" data-testid="animated-versions-top">{animatedVersions.length} animated {animatedVersions.length === 1 ? "version" : "versions"} &darr;</a>
                  </>
                )}
              </div>
              <RunSlotStage title={run.task} resetKey={id} artifacts={artifacts} defaultView={task?.defaultView ?? "3d"} deliverable={deliverable} initialView={parseViewChoice(view) ?? undefined} />
              {/* One downloads row: video, orbit and the standalone splat page. The splat page is packed by the console that
                  holds the run, so its button exists only where the site can reach one (BENCH_DEV / runner proxy); the
                  published site carries no packed pages (deploy/splat-publish-allowlist.txt) and shows no button. */}
              {(downloads.length > 0 || splatShare) && (
                <div className="bl-bw run-downloads" aria-label="Downloads">
                  <span className="dl-label">DOWNLOADS</span>
                  {/* Visitors only see what they can save; the operator keeps the greyed MP4 that says a backfill is owed. */}
                  <VideoDownloadLinks links={process.env.BENCH_DEV === "1" ? downloads : downloads.filter((d) => d.href)} />
                  {splatShare && <SplatShare run={run.id} buttonClassName="bl-btn" label="DOWNLOAD SPLAT HTML" />}
                </div>
              )}
              {run.variant && <AnimatedFromCard run={run} source={origin?.source ?? null} state={origin?.state ?? "deleted"} />}
              <AnimatedVersions versions={animatedVersions} />
              <StatTiles
                tone="a"
                stats={[
                  { label: "Cost", value: run.costUsd === null ? "—" : `$${run.costUsd.toFixed(2)}`, accent: true },
                  { label: "Duration", value: run.durationS === null ? "—" : `${Math.round(run.durationS)}s` },
                  { label: "Tool calls", value: num(run.toolCalls) },
                  { label: "Turns", value: num(run.turns) },
                ]}
              />
              {/* Environment provenance chips — which Blender/MCP produced this
                  run, and when. Old runs predate these fields → "—". */}
              <div className="bl-bw">
                <span className="bl-num">Blender {run.blenderVersion ?? "—"}</span>
                <span className="bl-num">MCP {run.mcpAddonVersion ?? run.mcpServerVersion ?? "—"}</span>
                <span className="bl-num">{formatStampDate(run.stamp)}</span>
              </div>
              <div className="bl-bw">
                <span className="bl-num">
                  Tokens: {num(run.tokensIn)}/{num(run.tokensOut)}
                </span>
                <span className="bl-num">
                  Vision: {run.visionUsed ? "✓" : "✗"}
                </span>
                {run.video && (
                  <span className="bl-num">
                    Anim: {num(run.videoFramesRendered)}/{num(run.videoFramesExpected)}
                    {run.videoFps === null ? "" : ` @ ${run.videoFps}fps`}
                  </span>
                )}
                <span className="bl-num">
                  Votes W-L-T: {tally.w}-{tally.l}-{tally.t}
                </span>
                {run.reasoning && (
                  <span className="bl-num">
                    reasoning: effort {run.reasoning}
                  </span>
                )}
                <span className={run.doneDeclared ? "bl-btn on" : "bl-btn"}>
                  {run.doneDeclared ? "DONE ✓" : "NO DONE"}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Block 2 - Era B CRT transcript (streamed: reading the transcript is the slow part) */}
        <Suspense fallback={<div className="ng-line">LOADING TRANSCRIPT...</div>}>
          <TranscriptBlock summary={run} label={label} animated={animated} />
        </Suspense>

        {/* Block 3 — complete, on-demand LLM/tool/provider transcript inspector. */}
        <FullTranscriptInspector runId={run.id} />
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
