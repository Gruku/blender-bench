// User intent: an index of every AI model on the bench, each linking to its own page that gathers all its runs —
// a gallery of tiles (best render + key numbers) by default, with a roomy table as the alternative view.
import Link from "next/link";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import { listRuns } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { overallVotes } from "@/lib/dimensions";
import { buildModeStandings } from "@/lib/modeStandings";
import { rankByRating } from "@/lib/standings";
import { labForModel, providerColor } from "@/lib/contestantLabel";
import { buildModelSummaries, modelName, type ModelSummary } from "@/lib/modelPage";
import { votesPerRun } from "@/lib/votesData";
import { imageUrl } from "@/lib/imageUrl";
import { repairedAssetUrl } from "@/lib/runRepair";
import type { RunSummary } from "@/lib/runsData";
import { pageMetadata } from "@/lib/seo";
import styles from "./models.module.css";

export const dynamic = "force-dynamic";
export const metadata = pageMetadata({
  title: "AI models tested in Blender",
  description: "Every AI model on BlenderBench AI, each with its own page of renders, 3D scenes, ratings, cost and time.",
  path: "/models",
});

type View = "tiles" | "table";
type Sort = "rank" | "runs" | "name";
const SORTS: { key: Sort; label: string }[] = [
  { key: "rank", label: "Rank" },
  { key: "runs", label: "Most runs" },
  { key: "name", label: "Name" },
];

const fmtCost = (v: number | null) => (v === null ? "—" : `$${v.toFixed(2)}`);
const fmtDur = (v: number | null) => (v === null ? "—" : v >= 120 ? `${Math.round(v / 60)} min` : `${Math.round(v)}s`);

function coverSrc(run: RunSummary | null, width: 320 | 640): string | null {
  if (!run) return null;
  const src = `/api/renders/${encodeURIComponent(run.id)}/${encodeURIComponent(run.renderFiles[0])}`;
  return imageUrl(repairedAssetUrl(src, run.repair)!, width) ?? null;
}

function rankLabel(m: ModelSummary<RunSummary>): string {
  return m.rank !== null ? `#${m.rank}` : m.rating ? "PROV" : "UNRATED";
}

export default async function ModelIndex({ searchParams }: { searchParams: Promise<{ view?: string; sort?: string }> }) {
  const sp = await searchParams;
  const view: View = sp.view === "table" ? "table" : "tiles";
  const sort: Sort = sp.sort === "runs" || sp.sort === "name" ? sp.sort : "rank";

  const runs = listRuns();
  // Full-mode ladder, the leaderboard's default board.
  const full = buildModeStandings(runs, overallVotes(listRatingVotes(runs))).find((b) => b.mode === "full")!;
  const ranks = rankByRating(full.rows);
  const rows = new Map(full.rows.map((r) => [r.contestant, r]));
  const tally = votesPerRun();
  const models = buildModelSummaries(
    runs,
    {
      rank: (c) => ranks.get(c) ?? null,
      rating: (c) => {
        const r = rows.get(c);
        return r && r.rating !== null ? { value: r.rating, provisional: r.provisional } : null;
      },
    },
    (id) => tally.get(id)?.w ?? 0,
  );
  if (sort === "runs") models.sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));
  if (sort === "name") models.sort((a, b) => modelName(a.model).localeCompare(modelName(b.model)));

  const href = (o: { view?: View; sort?: Sort }) => {
    const p = new URLSearchParams();
    const v = o.view ?? view;
    const s = o.sort ?? sort;
    if (v !== "tiles") p.set("view", v);
    if (s !== "rank") p.set("sort", s);
    const q = p.toString();
    return q ? `/models?${q}` : "/models";
  };
  const ranked = models.filter((m) => m.rank !== null).length;

  return (
    <>
      <div className="page">
        <Masthead active="models" />
      </div>
      <div className="sec stack">
        <div className="ted-strip">
          <h1 className="name as-title">AI models on the bench</h1>
          <Link className="bl-btn" href="/leaderboard">Leaderboard &rarr;</Link>
        </div>

        <div className="b4">
          <div className="b4-app">
            <div className={styles.bar} data-testid="models-controls">
              <div className={styles.group} role="group" aria-label="View">
                <span className={styles.lbl}>View</span>
                <Link className={view === "tiles" ? "b4-btn on" : "b4-btn"} href={href({ view: "tiles" })} aria-current={view === "tiles" ? "true" : undefined}>Tiles</Link>
                <Link className={view === "table" ? "b4-btn on" : "b4-btn"} href={href({ view: "table" })} aria-current={view === "table" ? "true" : undefined}>Table</Link>
              </div>
              <div className={styles.group} role="group" aria-label="Sort">
                <span className={styles.lbl}>Sort</span>
                {SORTS.map((s) => (
                  <Link key={s.key} className={sort === s.key ? "b4-btn on" : "b4-btn"} href={href({ sort: s.key })} aria-current={sort === s.key ? "true" : undefined}>
                    {s.label}
                  </Link>
                ))}
              </div>
              <span className={styles.count}>
                {models.length} models · {ranked} ranked · rank and rating from the full-mode leaderboard, PROV = too few votes to rank
              </span>
            </div>

            {view === "tiles" ? (
              <div className={styles.grid} data-testid="models-tiles">
                {models.map((m) => {
                  const lab = labForModel(m.model);
                  const src = coverSrc(m.cover, 640);
                  return (
                    <Link key={m.model} className={styles.tile} href={`/models/${encodeURIComponent(m.model)}`} prefetch={false}>
                      <div className={styles.shot}>
                        {src ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={src} alt={`A render by ${modelName(m.model)}`} loading="lazy" decoding="async" />
                        ) : (
                          <div className={styles.none}>no render yet</div>
                        )}
                        <span className={m.rank !== null ? `${styles.badge} ${styles.ranked}` : styles.badge}>{rankLabel(m)}</span>
                      </div>
                      <div className={styles.body}>
                        <div>
                          <div className={styles.name}>{modelName(m.model)}</div>
                          <div className={styles.lab}>
                            <span className={styles.dot} style={{ background: providerColor(lab) }} aria-hidden="true" />
                            {lab ?? "Unknown lab"} · {m.setups} {m.setups === 1 ? "setup" : "setups"}
                          </div>
                        </div>
                        <div className={styles.stats}>
                          <div className={styles.stat}>
                            <b>{m.rating ? m.rating.value : "—"}{m.rating?.provisional && <span className={styles.prov}> prov</span>}</b>
                            <span>Rating</span>
                          </div>
                          <div className={styles.stat}><b>{m.runs} · {m.ok}</b><span>Runs · OK</span></div>
                          <div className={styles.stat}><b>{m.tasks}</b><span>Tasks</span></div>
                          <div className={styles.stat}><b>{Math.round(m.doneRate * 100)}%</b><span>Done</span></div>
                          <div className={styles.stat}><b>{fmtCost(m.avgCost)}</b><span>Avg cost</span></div>
                          <div className={styles.stat}><b>{fmtDur(m.avgDurationS)}</b><span>Avg time</span></div>
                        </div>
                      </div>
                    </Link>
                  );
                })}
              </div>
            ) : (
              <div className={styles.tableWrap} data-testid="models-table">
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Rank</th>
                      <th className={styles.hideSm}></th>
                      <th>Model</th>
                      <th className={styles.hideSm}>Lab</th>
                      <th className="r">Rating</th>
                      <th className={`r ${styles.hideSm}`}>Setups</th>
                      <th className="r">Runs · OK</th>
                      <th className={`r ${styles.hideSm}`}>Tasks</th>
                      <th className={`r ${styles.hideSm}`}>Done</th>
                      <th className={`r ${styles.hideSm}`}>Avg cost</th>
                      <th className={`r ${styles.hideSm}`}>Avg time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {models.map((m) => {
                      const lab = labForModel(m.model);
                      const src = coverSrc(m.cover, 320);
                      const to = `/models/${encodeURIComponent(m.model)}`;
                      return (
                        <tr key={m.model}>
                          <td className={styles.rankCell}>{rankLabel(m)}</td>
                          <td className={styles.hideSm}>
                            <Link href={to} className={styles.thumb} prefetch={false} tabIndex={-1} aria-hidden="true">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              {src && <img src={src} alt="" loading="lazy" decoding="async" />}
                            </Link>
                          </td>
                          <td><Link href={to} className={styles.tname} prefetch={false}>{modelName(m.model)}</Link></td>
                          <td className={styles.hideSm}>
                            <span className={styles.lab}>
                              <span className={styles.dot} style={{ background: providerColor(lab) }} aria-hidden="true" />
                              {lab ?? "—"}
                            </span>
                          </td>
                          <td className="r">{m.rating ? m.rating.value : "—"}{m.rating?.provisional && <span className={styles.prov}> prov</span>}</td>
                          <td className={`r ${styles.hideSm}`}>{m.setups}</td>
                          <td className="r">{m.runs} · {m.ok}</td>
                          <td className={`r ${styles.hideSm}`}>{m.tasks}</td>
                          <td className={`r ${styles.hideSm}`}>{Math.round(m.doneRate * 100)}%</td>
                          <td className={`r ${styles.hideSm}`}>{fmtCost(m.avgCost)}</td>
                          <td className={`r ${styles.hideSm}`}>{fmtDur(m.avgDurationS)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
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
