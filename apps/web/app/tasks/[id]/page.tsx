import Link from "next/link";
import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import Markdown from "@/components/Markdown";
import TaskStatusBadge from "@/components/TaskStatusBadge";
import TaskKindBadges from "@/components/TaskKindBadges";
import AnimatedTaskIcon from "@/components/AnimatedTaskIcon";
import TaskReferences from "@/components/TaskReferences";
import { ImageModalProvider } from "@/components/ImageModal";
import { isAnimatedTask, taskKinds } from "@/lib/taskKinds";
import { referenceUrls } from "@/lib/taskReferences";
import { getTask, runsForTask, listBlocks, composePrompt, taskPromptVersion } from "@/lib/tasksData";
import { contestantLabel } from "@/lib/contestantLabel";
import { modelHref } from "@/lib/modelPage";
import { runShortLabel } from "@/lib/runLabel";
import { listRuns, variantSources } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { buildStandings } from "@/lib/standings";
import { renderUrl, runArtifacts } from "@/lib/artifacts";
import { imageUrl } from "@/lib/imageUrl";
import { breadcrumbJsonLd, clip, pageMetadata } from "@/lib/seo";
import JsonLd from "@/components/JsonLd";
import { SOURCE_STATE_CHIP } from "@/lib/variantRuns";
import { splitHintLine, variantId } from "@/lib/taskVariants";

export const dynamic = "force-dynamic";

const MAX_DIFFICULTY = 5;

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const task = getTask((await params).id);
  if (!task) return {};
  const shown = runsForTask(task.id).filter((r) => r.status === "ok");
  // A run that rendered black would make a black link card; with no usable render the site picture is used.
  const frame = shown.filter((r) => !r.heroBlank).map((r) => runArtifacts(r).frames[0]).find(Boolean);
  return pageMetadata({
    title: `${task.title}: AI models in Blender`,
    description: clip(`${shown.length ? `${shown.length} AI ${shown.length === 1 ? "run" : "runs"}` : "AI runs"} on "${task.title}" in Blender. The brief: ${task.prompt}`),
    path: `/tasks/${encodeURIComponent(task.id)}`,
    image: imageUrl(frame, 1280),
  });
}

export default async function TaskDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const task = getTask(id);
  if (!task) notFound();

  const runs = runsForTask(task.id);
  const isVariant = !!task.variant;
  const base = isVariant && task.baseTask ? getTask(task.baseTask) : null;
  const animatedVersion = !isVariant ? getTask(variantId(task.id)) : null;
  const animatedRuns = animatedVersion ? runsForTask(animatedVersion.id) : [];
  const sources = isVariant ? variantSources(runs) : new Map<string, never>();
  // Standings from the votes cast on this task only (an animated version is its own pool).
  const standings = isVariant
    ? buildStandings(runs.filter((r) => r.status === "ok"), listRatingVotes(listRuns()).filter((v) => v.task === task.id))
    : null;
  const hintSplit = isVariant ? splitHintLine(task.prompt, task.extraHeaders?.animate_hint) : null;
  const filled = Math.max(0, Math.min(MAX_DIFFICULTY, task.difficulty));
  const { segments } = composePrompt(task, listBlocks());
  const currentPromptVersion = taskPromptVersion(task);

  return (
    <>
      <JsonLd data={breadcrumbJsonLd([{ name: "Tasks", path: "/tasks" }, { name: task.title, path: `/tasks/${task.id}` }])} />
      <div className="page">
        <Masthead active="tasks" />
      </div>

      <div className="sec stack">
        {/* Header strip — Era A */}
        <div className="ted-strip">
          <h1 className="name as-title">{task.title} <AnimatedTaskIcon animated={isAnimatedTask(task)} /></h1>
          <TaskStatusBadge status={task.status} />
          <TaskKindBadges kinds={taskKinds(task)} />
          <span className="bl-num">
            Category: {task.category || "—"}
          </span>
          <span className="bl-num">
            Capture: {task.capture || "—"}
          </span>
          <span className="bl-num">Prompt: {currentPromptVersion}</span>
          {isVariant && base && (
            <Link className="bl-btn" href={`/tasks/${base.id}`} data-testid="variant-base-link">Animates: {base.title} &rarr;</Link>
          )}
          {animatedVersion && (
            <Link className="bl-btn hot" href={`/tasks/${encodeURIComponent(animatedVersion.id)}`} data-testid="animated-version-link">
              Animated version &rarr; <b>{animatedRuns.length}</b> {animatedRuns.length === 1 ? "run" : "runs"}
            </Link>
          )}
          <span className="bl-num">
            Difficulty:{" "}
            <span className="ted-bar">
              <span className="on">{"▮".repeat(filled)}</span>
              <span className="off">{"░".repeat(MAX_DIFFICULTY - filled)}</span>
            </span>
          </span>
        </div>

        <ImageModalProvider>
          <TaskReferences urls={referenceUrls(task)} />
        </ImageModalProvider>

        {/* Text Editor block — the COMPOSED prompt (blocks + body), labeled */}
        <div className="ted">
          <div className="ted-title">TX: {task.id}.md — composed prompt</div>
          <div className="ted-body">
            {segments.map((seg, i) => {
              if (seg.kind === "warning") {
                return (
                  <div key={i} className="ted-warn">
                    ⚠ {seg.text}
                  </div>
                );
              }
              return (
                <div key={i} className="ted-seg">
                  {seg.kind === "block" && (
                    <div className="ted-seg-label">
                      ── block: {seg.id}@{seg.version} ({seg.position}{seg.scope === "all" ? ", global" : ""}) ──
                    </div>
                  )}
                  <div className="ted-content">
                    {isVariant && seg.kind !== "block" && splitHintLine(seg.text, task.extraHeaders?.animate_hint) ? (
                      (() => {
                        const parts = splitHintLine(seg.text, task.extraHeaders?.animate_hint)!;
                        return (
                          <>
                            <Markdown>{parts.before}</Markdown>
                            <div className="ted-hint" data-testid="variant-hint">
                              <span className="ted-hint-tag">HINT FROM THE BASE TASK</span> {parts.line}
                            </div>
                            <Markdown>{parts.after}</Markdown>
                          </>
                        );
                      })()
                    ) : (
                      <Markdown>{seg.text}</Markdown>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {isVariant && (
          <div className="bl-app" data-testid="variant-intro">
            <div className="bl-hdr">
              <span className="brand">HOW THIS TASK WORKS</span>
            </div>
            <div className="bl-vp variant-intro">
              Each contestant opens its <b>own finished scene</b> from {base ? <Link href={`/tasks/${base.id}`}>{base.title}</Link> : "the base task"}, animates it and films it. It has its own votes and its own standings;{" "}
              {hintSplit ? "the line marked above is the one thing that differs between scenes." : "this scene has no hint, so the contestant chooses what moves."}{" "}
              Every comparison below shows what each model started from beside what it made.
            </div>
          </div>
        )}

        {isVariant && standings && (
          <div className="bl-app" data-testid="variant-standings">
            <div className="bl-hdr">
              <span className="brand">STANDINGS ON THIS TASK</span>
              <span className="stats">{standings.decisiveVotes} decisive votes</span>
            </div>
            <div className="bl-vp variant-table">
              <table>
                <tbody>
                  <tr>
                    <th>CONTESTANT</th>
                    <th className="r">RATING</th>
                    <th className="r">VOTES</th>
                    <th className="r">RUNS</th>
                  </tr>
                  {standings.rows.length === 0 ? (
                    <tr><td colSpan={4}>&gt; no finished runs yet</td></tr>
                  ) : (
                    standings.rows.map((row) => (
                      <tr key={row.contestant}>
                        <td>{contestantLabel(row.contestant)}</td>
                        <td className="r">{row.rating === null ? "—" : row.rating}{row.provisional && row.rating !== null ? " ·prov" : ""}</td>
                        <td className="r">{row.votes}</td>
                        <td className="r">{row.runs}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {isVariant && runs.length > 0 && (
          <div className="bl-app" data-testid="variant-grid">
            <div className="bl-hdr">
              <span className="brand">FROM SCENE TO ANIMATION</span>
              <span className="stats">source still &rarr; animation</span>
            </div>
            <div className="bl-vp variant-grid">
              {runs.map((run) => {
                const info = sources.get(run.id);
                const source = info?.source ?? null;
                const chip = info ? SOURCE_STATE_CHIP[info.state] : null;
                const sourceFile = source?.renderFiles[0];
                const poster = run.renderFiles[0];
                return (
                  <div key={run.id} className="variant-card" data-testid="variant-card">
                    <div className="variant-card-head">
                      <b>{contestantLabel(run.contestant)}</b>
                      <span>{runShortLabel(run)}</span>
                      {run.noMotion === true && <span className="kind-chip" title="Nothing but the camera moved, so this run is not offered for voting.">NO MOTION · NOT VOTED ON</span>}
                      {run.status !== "ok" && <span className="kind-chip">{run.status}</span>}
                    </div>
                    <div className="variant-card-pair">
                      <figure>
                        {source && sourceFile ? (
                          <Link href={`/runs/${source.id}`}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={imageUrl(renderUrl(source.id, sourceFile), 320)} alt={`Scene before animation, ${contestantLabel(run.contestant)}`} loading="lazy" />
                          </Link>
                        ) : (
                          <div className="variant-card-none">scene not available</div>
                        )}
                        <figcaption>scene before animation</figcaption>
                      </figure>
                      <span className="variant-card-arrow" aria-hidden="true">&rarr;</span>
                      <figure>
                        {poster ? (
                          <Link href={`/runs/${run.id}`}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={imageUrl(renderUrl(run.id, poster), 320)} alt={`Animation, ${contestantLabel(run.contestant)}`} loading="lazy" />
                          </Link>
                        ) : (
                          <div className="variant-card-none">no render</div>
                        )}
                        <figcaption>{run.video ? "animation (open the run to play it)" : "animation"}</figcaption>
                      </figure>
                    </div>
                    {chip && <span className="kind-chip" title={chip.title} data-testid="source-chip">{chip.label}</span>}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Runs on this task */}
        <div className="bl-app">
          <div className="bl-hdr">
            <span className="brand">RUNS ON THIS TASK</span>
            <Link className="stats" href={`/gallery?task=${task.id}`}>
              view in gallery &rarr;
            </Link>
          </div>
          <div className="bl-vp">
            <table>
              <tbody>
                <tr>
                  <th>RUN</th>
                  <th>PROMPT</th>
                  <th>CONTESTANT</th>
                  {isVariant && <th>SOURCE</th>}
                  <th>STATUS</th>
                  <th className="r">COST</th>
                </tr>
                {runs.length === 0 ? (
                  <tr>
                    <td colSpan={isVariant ? 6 : 5}>&gt; no runs on this task yet</td>
                  </tr>
                ) : (
                  runs.map((run) => (
                    <tr key={run.id} className={run.status !== "ok" ? "sel" : undefined}>
                      <td>
                        <Link href={`/runs/${run.id}`}>{runShortLabel(run)}</Link>
                      </td>
                      <td>{run.promptVersion}{run.promptVersion !== currentPromptVersion ? ` → latest ${currentPromptVersion}` : ""}</td>
                      <td><Link href={modelHref(run.contestant)}>{contestantLabel(run.contestant)}</Link></td>
                      {isVariant && (
                        <td>
                          {run.variant ? (sources.get(run.id)?.source ? <Link href={`/runs/${sources.get(run.id)!.source!.id}`}>source run</Link> : "not available") : "—"}
                        </td>
                      )}
                      <td>{run.status}</td>
                      <td className="r">{run.costUsd === null ? "—" : `$${run.costUsd.toFixed(2)}`}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
