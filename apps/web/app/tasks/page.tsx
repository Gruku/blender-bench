import Link from "next/link";
import Masthead from "@/components/Masthead";
import { pageMetadata } from "@/lib/seo";
import SiteFooter from "@/components/SiteFooter";
import { listTasks, taskPromptVersion } from "@/lib/tasksData";
import { listRuns } from "@/lib/runsData";
import TaskStatusBadge from "@/components/TaskStatusBadge";
import TaskKindBadges from "@/components/TaskKindBadges";
import AnimatedTaskIcon from "@/components/AnimatedTaskIcon";
import { isAnimatedTask, taskKinds } from "@/lib/taskKinds";
import { sortByStatus } from "@/lib/promptCompose";
import { listVotes } from "@/lib/votesData";
import { nestVariantTasks } from "@/lib/taskVariants";

export const dynamic = "force-dynamic";
export const metadata = pageMetadata({
  title: "3D tasks the AI models are given",
  description: "The Blender briefs every AI model receives, from single objects to animated scenes, with the results for each.",
  path: "/tasks",
});

const MAX_DIFFICULTY = 5;

/** Filled/empty block bar, e.g. difficulty 2 → "▮▮░░". */
function difficultyBar(n: number): string {
  const filled = Math.max(0, Math.min(MAX_DIFFICULTY, n));
  return "▮".repeat(filled) + "░".repeat(MAX_DIFFICULTY - filled);
}

export default async function TaskLibrary({ searchParams }: { searchParams: Promise<{ animated?: string }> }) {
  const { animated } = await searchParams;
  const animatedOnly = animated === "1";
  const runCounts = new Map<string, number>();
  for (const run of listRuns()) {
    runCounts.set(run.task, (runCounts.get(run.task) ?? 0) + 1);
  }
  const voteCounts = new Map<string, number>();
  for (const vote of listVotes()) voteCounts.set(vote.task, (voteCounts.get(vote.task) ?? 0) + 1);
  // An animated version is listed once it has runs (the generated ones with none would double the list with empty rows;
  // its page and the base task's link still exist). It sits under its base as a sub-row.
  const all = sortByStatus(listTasks(undefined, { variants: true })).filter((t) => !t.variant || (runCounts.get(t.id) ?? 0) > 0);
  const animatedCount = all.filter(isAnimatedTask).length;
  const rows = animatedOnly
    ? all.filter(isAnimatedTask).map((task) => ({ task, nested: false }))
    : nestVariantTasks(all);
  const tasks = rows.map((r) => r.task);

  return (
    <>
      <div className="page">
        <Masthead active="tasks" />
      </div>

      <div className="sec">
        <div className="bench-wrap">
          <div className="bench-scroll">
            <div className="bl-frame">
              <h1 className="bl-title as-title">
                <span className="lamp" aria-hidden="true"></span> BlenderBench AI — task library
              </h1>
              <div className="bl-app">
                <div className="bl-hdr">
                  <span className="brand">Blender-Bench V1.0</span>
                  <span className="stats">Ta:{tasks.length}</span>
                </div>

                <div className="tasks-filter" role="group" aria-label="Which tasks to list">
                  <Link className={`bl-btn${animatedOnly ? "" : " on"}`} href="/tasks" aria-current={animatedOnly ? undefined : "true"}>ALL TASKS</Link>
                  <Link className={`bl-btn${animatedOnly ? " on" : ""}`} href="/tasks?animated=1" aria-current={animatedOnly ? "true" : undefined}>ANIMATED ONLY ({animatedCount})</Link>
                  <span className="tasks-filter-note">{animatedOnly ? "tasks judged on motion: animated tasks and animated versions of scenes" : "an animated version sits under its task once it has runs"}</span>
                </div>

                <div className="bl-vp">
                  <table>
                    <tbody>
                      <tr>
                        <th>ID</th>
                        <th>TITLE</th>
                        <th>CATEGORY</th>
                        <th>PROMPT</th>
                        <th>DIFFICULTY</th>
                        <th>CAPTURE</th>
                        <th className="r">BLOCKS</th>
                        <th className="r">RUNS</th>
                        <th className="r">VOTES</th>
                      </tr>
                      {tasks.length === 0 ? (
                        <tr>
                          <td colSpan={9}>&gt; {animatedOnly ? "no animated tasks yet" : "no tasks authored yet"}</td>
                        </tr>
                      ) : (
                        rows.map(({ task, nested }) => (
                          <tr key={task.id} className={nested ? "task-sub" : undefined}>
                            <td>
                              {nested && <span aria-hidden="true">↳ </span>}
                              <Link href={`/tasks/${encodeURIComponent(task.id)}`}>{task.id}</Link>
                            </td>
                            <td>{task.title} <AnimatedTaskIcon animated={isAnimatedTask(task)} /> <TaskStatusBadge status={task.status} /> <TaskKindBadges kinds={taskKinds(task)} /></td>
                            <td>{task.category || "—"}</td>
                            <td>{taskPromptVersion(task)}</td>
                            <td>
                              <span className="ted-bar">{difficultyBar(task.difficulty)}</span>
                            </td>
                            <td>{task.capture || "—"}</td>
                            <td className="r">{task.blocks?.length ?? 0}</td>
                            <td className="r">{runCounts.get(task.id) ?? 0}</td>
                            <td className="r">{voteCounts.get(task.id) ?? 0}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="bl-bw">
                  <Link className="bl-btn" href="/leaderboard">
                    LEADERBOARD
                  </Link>
                  <Link className="bl-btn" href="/gallery">
                    GALLERY
                  </Link>
                  <span className="bl-btn on">TASKS</span>
                  <Link className="bl-btn" href="/runs">
                    RUNS
                  </Link>
                  <span className="spacer"></span>
                  <Link className="bl-btn hot" href="/vote">
                    <b>VOTE A/B</b>
                  </Link>
                </div>
              </div>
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
