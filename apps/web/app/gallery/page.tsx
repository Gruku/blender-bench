import { imageUrl } from "@/lib/imageUrl";
import { repairedAssetUrl } from "@/lib/runRepair";
import { paginate } from "@/lib/pagination";
import Link from "next/link";
import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import { listRuns } from "@/lib/runsData";
import { listTasks, animatedTaskIds } from "@/lib/tasksData";
import AnimatedTaskIcon from "@/components/AnimatedTaskIcon";
import { resolveRunId, compareHref } from "@/lib/compare";
import { contestantLabel } from "@/lib/contestantLabel";
import { modelHref } from "@/lib/modelPage";
import { runShortLabel } from "@/lib/runLabel";
import GalleryTaskPicker from "@/components/GalleryTaskPicker";
import { buildSceneEntries } from "@/lib/sceneEntries";
import GalleryVoteStrip from "@/components/GalleryVoteStrip";

export const dynamic = "force-dynamic";
export const metadata = pageMetadata({
  title: "Gallery of AI-made Blender renders",
  description: "Renders and 3D scenes that AI models built in Blender by themselves, side by side for every task.",
  path: "/gallery",
});

export default async function Gallery({
  searchParams,
}: {
  searchParams: Promise<{ task?: string; cmpA?: string; cmpB?: string; page?: string }>;
}) {
  const { task, cmpA: rawA, cmpB: rawB, page: requestedPage } = await searchParams;
  const allRuns = listRuns();
  const taskSet = Array.from(new Set(allRuns.map((r) => r.task))).sort();
  const active = task && taskSet.includes(task) ? task : "all";
  const runs = active === "all" ? allRuns : allRuns.filter((r) => r.task === active);
  const pagination = paginate(runs, requestedPage);
  const crumb = active === "all" ? "//runs/" : `//runs/${active}/`;

  // Animated versions are tasks here too ("<title> · animated"), so the picker and the card titles name them.
  const tasksWithVariants = listTasks(undefined, { variants: true });
  const titleById = new Map(tasksWithVariants.map((t) => [t.id, t.title]));
  const animatedIds = animatedTaskIds();
  const known = new Set(allRuns.map((r) => r.id));
  const cmpA = resolveRunId(rawA, known);
  const cmpB = resolveRunId(rawB, known);
  const runOf = (id: string | null) => (id ? (allRuns.find((x) => x.id === id) ?? null) : null);
  const labelOf = (id: string) => {
    const r = runOf(id);
    return r ? `${r.task} · ${contestantLabel(r.contestant)} · r${r.round}` : id;
  };

  // Jump target for the tray: the first staged run pins the scene; the second
  // joins only when it is the SAME scene and a different contestant, otherwise it
  // is flagged as not comparable (no silent apples-vs-oranges).
  const trayA = runOf(cmpA);
  const trayB = runOf(cmpB);
  const trayPrimary = trayA ?? trayB;
  const traySecondary = trayA ? trayB : null;
  const secondaryComparable =
    !!trayPrimary &&
    !!traySecondary &&
    traySecondary.task === trayPrimary.task &&
    traySecondary.contestant !== trayPrimary.contestant;
  const crossTaskTray = !!trayA && !!trayB && trayA.task !== trayB.task;
  const jumpHref = trayPrimary
    ? compareHref(trayPrimary.task, [
        trayPrimary.contestant,
        ...(secondaryComparable ? [traySecondary!.contestant] : []),
      ])
    : "/sandbox";

  // Build a /gallery URL preserving task + compare selection, applying overrides.
  const galHref = (o: { task?: string | null; cmpA?: string | null; cmpB?: string | null; page?: number }) => {
    const sp = new URLSearchParams();
    const t = o.task === undefined ? (active === "all" ? null : active) : o.task;
    const a = o.cmpA === undefined ? cmpA : o.cmpA;
    const b = o.cmpB === undefined ? cmpB : o.cmpB;
    if (t) sp.set("task", t);
    if (a) sp.set("cmpA", a);
    if (b) sp.set("cmpB", b);
    const page = o.page ?? (o.task !== undefined ? 1 : pagination.page);
    if (page > 1) sp.set("page", String(page));
    const q = sp.toString();
    return q ? `/gallery?${q}` : "/gallery";
  };

  // Scene picker: every scene that has runs, with its previews; every href preserves the current compare-tray selection.
  const sceneEntries = buildSceneEntries(allRuns, tasksWithVariants, { variants: true });
  const sceneHrefs: Record<string, string> = { all: galHref({ task: null }) };
  for (const t of taskSet) sceneHrefs[t] = galHref({ task: t });

  // Compare affordance target for a panel: toggle off if selected, else fill A→B.
  function compareFor(id: string): { href: string; selected: boolean } {
    if (id === cmpA) return { href: galHref({ cmpA: null }), selected: true };
    if (id === cmpB) return { href: galHref({ cmpB: null }), selected: true };
    if (!cmpA) return { href: galHref({ cmpA: id }), selected: false };
    if (!cmpB) return { href: galHref({ cmpB: id }), selected: false };
    return { href: galHref({ cmpB: id }), selected: false }; // both full → replace B
  }

  const selectedCount = (cmpA ? 1 : 0) + (cmpB ? 1 : 0);

  return (
    <>
      <div className="page">
        <Masthead active="gallery" />
        <h1 className="sr-only">Gallery of Blender renders made by AI models</h1>
      </div>

      <GalleryVoteStrip />

      <div className="sec">
        <div className="b4">
          <div className="b4-app">
            <div className="b4-hdr">
              <span className="b4-drop" aria-hidden="true">&#9662;</span>
              <span className="menu" aria-hidden="true">
                <span>File</span>
                <span>Add</span>
                <span>Compare</span>
                <span>Help</span>
              </span>
              <span className="b4-drop" aria-hidden="true">SR:2-Gallery &#9662;</span>
              <span className="right">Ru:{allRuns.length}</span>
            </div>

            <div className="gal-crumb">
              {active === "all" ? crumb : <Link prefetch={false} href={`/tasks/${active}`}>{crumb}</Link>}
            </div>

            <div className="b4-bw">
              <div className="b4-panel">
                <div className="ph">Scene</div>
                <div className="b4-row gal-picker-row">
                  <GalleryTaskPicker scenes={sceneEntries} hrefs={sceneHrefs} active={active} totalRuns={allRuns.length} />
                </div>
              </div>
            </div>

            {runs.length === 0 ? (
              <div className="gal-crumb">&gt; no runs on disk — bench idle</div>
            ) : (
              <div className="gal-grid">
                {pagination.items.map((run) => {
                  const render = run.renderFiles[0];
                  const renderUrl = render
                    ? `/api/renders/${encodeURIComponent(run.id)}/${encodeURIComponent(render)}`
                    : null;
                  const cmp = compareFor(run.id);
                  return (
                    <div key={run.id} className="gal-card">
                      <Link prefetch={false} href={`/runs/${run.id}`} className="gal-cardlink">
                        <div className="gal-thumb">
                          {renderUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img loading="lazy" decoding="async" className="render-img" src={imageUrl(repairedAssetUrl(renderUrl, run.repair)!, 960)} alt={`${run.task} by ${contestantLabel(run.contestant)}`} />
                          ) : (
                            <div className="nocap">NO CAPTURE</div>
                          )}
                          {renderUrl && run.cameraSource && (
                            <span className="cam-tag">{run.cameraSource === "model" ? "AI cam" : "auto"}</span>
                          )}
                        </div>
                        <div className="gal-file">
                          {titleById.get(run.task) ?? run.task}{" "}
                          <AnimatedTaskIcon animated={animatedIds.has(run.task)} /> · {runShortLabel(run)}
                        </div>
                      </Link>
                      <div className="gal-meta">
                        <Link prefetch={false} className="who" href={modelHref(run.contestant)} title="Every run of this model">{contestantLabel(run.contestant)}</Link>
                        {run.status !== "ok" ? (
                          <span className="b4-pill sel">{run.status.toUpperCase()}</span>
                        ) : (
                          <span className="b4-pill">{run.doneDeclared ? "DONE ✓" : "NO DONE"}</span>
                        )}
                      </div>
                      <div className="gal-actions">
                        <Link prefetch={false} rel="nofollow" className={cmp.selected ? "b4-btn on" : "b4-btn"} href={cmp.href}>
                          {cmp.selected ? "✓ IN COMPARE" : "+ COMPARE"}
                        </Link>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {pagination.pages > 1 && <nav className="b4-row" aria-label="Gallery pages" style={{ padding: 16, gap: 16 }}>
              {pagination.page > 1 && <Link prefetch={false} className="b4-btn" href={galHref({ page: pagination.page - 1 })}>← Previous</Link>}
              <span>Page {pagination.page} of {pagination.pages} · {runs.length} runs</span>
              {pagination.page < pagination.pages && <Link prefetch={false} className="b4-btn" href={galHref({ page: pagination.page + 1 })}>Next →</Link>}
            </nav>}

            {selectedCount > 0 && (
              <div className="b4-bw">
                <div className="b4-panel gal-tray">
                  <div className="ph">Compare tray — {selectedCount} of 2</div>
                  <div className="b4-row">
                    {cmpA && (
                      <span className="gal-tray-item">
                        A: {labelOf(cmpA)}{" "}
                        <Link prefetch={false} href={galHref({ cmpA: null })} className="b4-btn">
                          ✕
                        </Link>
                      </span>
                    )}
                    {cmpB && (
                      <span className={crossTaskTray ? "gal-tray-item off" : "gal-tray-item"}>
                        B: {labelOf(cmpB)}
                        {crossTaskTray && <span className="gal-tray-warn"> different scene — not comparable</span>}{" "}
                        <Link prefetch={false} href={galHref({ cmpB: null })} className="b4-btn">
                          ✕
                        </Link>
                      </span>
                    )}
                    <span className="spacer" style={{ flex: 1 }}></span>
                    <Link prefetch={false} href={galHref({ cmpA: null, cmpB: null })} className="b4-btn">
                      CLEAR
                    </Link>
                    {trayPrimary && (
                      <Link prefetch={false} className="b4-btn on" href={jumpHref}>
                        COMPARE &rarr;
                      </Link>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
