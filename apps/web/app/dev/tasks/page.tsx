import Link from "next/link";
import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import { listTasks, loadVariantTemplate, taskPromptVersion } from "@/lib/tasksData";
import { hasVariant } from "@/lib/taskVariants";
import { taskStatus, type TaskStatus } from "@/lib/promptCompose";
import TaskStatusBadge from "@/components/TaskStatusBadge";

const RETIRED_LABEL: Partial<Record<TaskStatus, string>> = {
  calibration: "CALIBRATION — hidden from voting and default pickers",
  archived: "ARCHIVED — history only",
};
import { buildMap, loadPlan } from "@/lib/taskPlan";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — task workshop [DEV]" };

export default function DevTasks() {
  if (process.env.BENCH_DEV !== "1") notFound();
  const plan = loadPlan();
  const allTasks = listTasks();
  // Retired (archived / calibration) tasks leave their brief/skill column for their own sections below.
  const sections = buildMap(plan, allTasks);
  const animateTemplate = loadVariantTemplate();
  const animatable = animateTemplate ? allTasks.filter((task) => hasVariant(task)).length : 0;

  return (
    <>
      <div className="page">
        <Masthead active="tx" />
      </div>

      <div className="sec">
        <div className="bench-wrap">
          <div className="bench-scroll">
            <div className="bl-frame">
              <div className="bl-title">
                <span className="lamp" aria-hidden="true"></span> Blender-Bench — task workshop [DEV]
              </div>
              <div className="bl-app">
                <div className="bl-hdr">
                  <span className="brand">Blender-Bench V1.0</span>
                  <span className="stats">BENCH_DEV — local authoring</span>
                </div>
                <div className="bl-vp">
                  {plan.error && <div className="ted-warn">⚠ could not read the plan — {plan.error}</div>}
                  {animateTemplate && (
                    <section className="tmap-suite" data-section="animate-template">
                      <h2 className="tmap-suite-hd">
                        ANIMATED VERSIONS
                        <span className="tmap-suite-id"> template {animateTemplate.version} · {animatable} tasks</span>
                      </h2>
                      <p className="tmap-about">
                        Every task that is not animated already has a generated animated version, written from one shared template. Say what should
                        move in a task's own page; change the wording of all of them here.
                      </p>
                      <Link className="bl-btn hot" href="/dev/variant-templates/animate">EDIT THE SHARED TEMPLATE</Link>
                    </section>
                  )}
                  {sections.map(({ suite, columns }) => (
                    <section key={suite.id} className="tmap-suite">
                      <h2 className="tmap-suite-hd">
                        {suite.title}
                        <span className="tmap-suite-id"> suite: {suite.id}</span>
                      </h2>
                      <p className="tmap-about">{suite.about}</p>
                      <div className="tmap-cols">
                        {columns.map(({ group, tasks: groupTasks, slots }) => (
                          <div key={group.id || "unsorted"} className="tmap-col">
                            <div className="tmap-col-hd">
                              {group.title}
                              <span className="tmap-count">
                                {groupTasks.length} authored{slots.length ? ` · ${slots.length} planned` : ""}
                              </span>
                            </div>
                            <p className="tmap-about">{group.about}</p>
                            {groupTasks.map((task) => (
                              <div key={task.id} className="tmap-card">
                                <Link className="tmap-card-title" href={`/dev/tasks/${task.id}`}>
                                  {task.title}
                                </Link>
                                <div className="tmap-meta">
                                  {task.id} · {task.category || "—"} · diff {task.difficulty} · {taskPromptVersion(task)}
                                </div>
                              </div>
                            ))}
                            {slots.map((slot) => (
                              <div key={slot.id} className="tmap-card tmap-slot">
                                <div className="tmap-slot-tag">PLANNED</div>
                                <div className="tmap-card-title">{slot.title}</div>
                                <div className="tmap-meta">
                                  {slot.id} · {slot.category}
                                </div>
                                <p className="tmap-pitch">{slot.pitch}</p>
                                <div className="tmap-meta">
                                  <b>inputs:</b> {slot.inputs.length ? slot.inputs.join(" · ") : "none"}
                                </div>
                                <div className="tmap-meta">
                                  <b>voters see:</b> {slot.voterView}
                                </div>
                                <Link className="bl-btn hot tmap-create" href={`/dev/tasks/new?slot=${slot.id}`}>
                                  + CREATE
                                </Link>
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    </section>
                  ))}
                  {(["calibration", "archived"] as const).map((status) => {
                    const rows = allTasks.filter((task) => taskStatus(task) === status);
                    if (!rows.length) return null;
                    return (
                      <section key={status} className="tmap-suite" data-section={status}>
                        <h2 className="tmap-suite-hd">
                          {RETIRED_LABEL[status]}
                          <span className="tmap-suite-id"> {rows.length} task{rows.length === 1 ? "" : "s"}</span>
                        </h2>
                        <div className="tmap-cols">
                          {rows.map((task) => (
                            <div key={task.id} className="tmap-card">
                              <Link className="tmap-card-title" href={`/dev/tasks/${task.id}`}>
                                {task.title}
                              </Link>{" "}
                              <TaskStatusBadge status={task.status} />
                              <div className="tmap-meta">
                                {task.id} · {task.category || "—"} · diff {task.difficulty} · {taskPromptVersion(task)}
                              </div>
                            </div>
                          ))}
                        </div>
                      </section>
                    );
                  })}
                </div>
                <div className="bl-bw">
                  <Link className="bl-btn hot" href="/dev/tasks/new">
                    + NEW TASK
                  </Link>
                  <Link className="bl-btn" href="/dev/blocks">
                    BLOCK LIBRARY
                  </Link>
                  <Link className="bl-btn" href="/dev/system-prompt">
                    SYSTEM PROMPT
                  </Link>
                  <span className="spacer"></span>
                  <Link className="bl-btn" href="/tasks">
                    VIEW LIBRARY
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
