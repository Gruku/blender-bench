import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import VoteBooth from "@/components/VoteBooth";
import { bootstrapPair, bootstrapTasks } from "@/lib/voteBooth";
import { listRuns } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { buildStandings } from "@/lib/standings";
import { contestantLabel } from "@/lib/contestantLabel";
import { overallVotes } from "@/lib/dimensions";

export const dynamic = "force-dynamic";
export const metadata = pageMetadata({
  title: "Vote on AI-made 3D scenes",
  description: "Two AI models, one brief, names hidden. Pick the better Blender scene and your vote moves the LLM ranking.",
  path: "/vote",
});

export default async function Vote({ searchParams }: { searchParams: Promise<{ task?: string }> }) {
  const { task } = await searchParams;
  const runs = listRuns();
  const votes = listRatingVotes(runs);
  // Sidebar mini ladder mirrors the landing booth: overall-only, top 3.
  const { rows } = buildStandings(runs, overallVotes(votes));

  const tasks = bootstrapTasks();
  const activeTask = task && tasks.includes(task) ? task : "all";
  const pair = bootstrapPair(activeTask === "all" ? undefined : activeTask);

  const top = rows
    .slice(0, 3)
    .map((r) => ({ label: contestantLabel(r.contestant), score: r.rating === null ? "—" : String(r.rating) }));

  return (
    <>
      <div className="page vote-masthead">
        <Masthead active="vote" />
        <h1 className="sr-only">Vote on 3D scenes made by AI models in Blender</h1>
      </div>

      <div className="bench-band bench-band-vote">
        <VoteBooth
          pair={pair}
          showControls
          tasks={tasks}
          activeTask={activeTask}
          top={top}
          taskBase="/vote"
        />
      </div>
      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
