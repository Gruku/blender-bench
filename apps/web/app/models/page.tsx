// User intent: an index of every AI model on the bench, each linking to its own page that gathers all its runs.
import type { ReactNode } from "react";
import Link from "next/link";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import { listRuns } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { overallVotes } from "@/lib/dimensions";
import { buildModeStandings } from "@/lib/modeStandings";
import { rankByRating } from "@/lib/standings";
import { labForModel } from "@/lib/contestantLabel";
import { groupByModel, modelName } from "@/lib/modelPage";
import { pageMetadata } from "@/lib/seo";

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

export const metadata = pageMetadata({
  title: "AI models tested in Blender",
  description: "Every AI model on BlenderBench AI, each with its own page of renders, 3D scenes, ratings, cost and time.",
  path: "/models",
});

export default function ModelIndex() {
  const runs = listRuns();
  // Best full-mode rank of any of the model's setups, so the list reads in leaderboard order.
  const full = buildModeStandings(runs, overallVotes(listRatingVotes(runs))).find((b) => b.mode === "full")!;
  const ranks = rankByRating(full.rows);
  const ratingOf = new Map(full.rows.map((r) => [r.contestant, r]));
  const models = [...groupByModel(runs)].map(([model, list]) => {
    const contestantRanks = [...new Set(list.map((r) => r.contestant))].map((c) => ranks.get(c) ?? null).filter((r): r is number => r !== null);
    const rated = [...new Set(list.map((r) => r.contestant))].map((c) => ratingOf.get(c)).filter((r) => r && r.rating !== null).sort((a, b) => b!.rating! - a!.rating!)[0] ?? null;
    return {
      model,
      rating: rated ? { value: rated.rating!, provisional: rated.provisional } : null,
      lab: labForModel(model),
      setups: new Set(list.map((r) => r.contestant)).size,
      runs: list.length,
      ok: list.filter((r) => r.status === "ok").length,
      tasks: new Set(list.map((r) => r.task)).size,
      rank: contestantRanks.length ? Math.min(...contestantRanks) : null,
    };
  });
  models.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || (b.rating?.value ?? -Infinity) - (a.rating?.value ?? -Infinity) || b.runs - a.runs || a.model.localeCompare(b.model));

  return (
    <>
      <div className="page">
        <Masthead active="models" />
      </div>
      <div className="sec stack">
        <div className="ted-strip">
          <h1 className="name as-title">AI models on the bench</h1>
          <span className="bl-num">{models.length} models</span>
          <Link className="bl-btn" href="/leaderboard">Leaderboard &rarr;</Link>
        </div>
        <Section title="MODELS" note="pick a model to see all its runs · prov = too few votes to rank">
            <div className="bl-vp scrollx">
            <table>
              <tbody>
                <tr>
                  <th>MODEL</th>
                  <th>LAB</th>
                  <th className="r">BEST RANK</th>
                  <th className="r">RATING · FULL</th>
                  <th className="r">SETUPS</th>
                  <th className="r">RUNS · OK</th>
                  <th className="r">TASKS</th>
                </tr>
                {models.map((m) => (
                  <tr key={m.model}>
                    <td><Link href={`/models/${encodeURIComponent(m.model)}`}>{modelName(m.model)}</Link></td>
                    <td>{m.lab ?? "—"}</td>
                    <td className="r">{m.rank === null ? "—" : `#${m.rank}`}</td>
                    <td className="r">{m.rating === null ? "—" : `${m.rating.value}${m.rating.provisional ? " ·prov" : ""}`}</td>
                    <td className="r">{m.setups}</td>
                    <td className="r">{m.runs} · {m.ok}</td>
                    <td className="r">{m.tasks}</td>
                  </tr>
                ))}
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
