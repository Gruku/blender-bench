import "server-only";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { tasksDir } from "./tasksData";
import { isRetiredStatus, type BenchTask } from "./promptCompose";

// User intent: load tasks/_plan.yaml and lay real tasks + planned slots out as the
// suite map (suite -> group columns) that /dev/tasks renders. A slot counts as
// authored once tasks/<slot id>.md exists, so the map never needs hand-ticking.

export type PlanGroup = { id: string; title: string; about: string };
export type PlanSuite = {
  id: string;
  title: string;
  about: string;
  groupField: "brief" | "skill";
  groups: PlanGroup[];
};
export type PlannedSlot = {
  id: string;
  suite: string;
  group: string;
  category: string;
  title: string;
  pitch: string;
  inputs: string[];
  voterView: string;
};
export type TaskPlan = { suites: PlanSuite[]; planned: PlannedSlot[]; error?: string };

export type MapColumn = {
  group: PlanGroup;
  tasks: BenchTask[];
  slots: PlannedSlot[];
};
export type MapSection = { suite: PlanSuite; columns: MapColumn[] };

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Parse the plan YAML; malformed entries are dropped rather than thrown. */
export function parsePlan(raw: string): TaskPlan {
  const doc = (parseYaml(raw) ?? {}) as Record<string, unknown>;
  const suites: PlanSuite[] = [];
  for (const s of Array.isArray(doc.suites) ? (doc.suites as Record<string, unknown>[]) : []) {
    const id = str(s?.id);
    if (!id) continue;
    const groups: PlanGroup[] = [];
    for (const g of Array.isArray(s.groups) ? (s.groups as Record<string, unknown>[]) : []) {
      const gid = str(g?.id);
      if (gid) groups.push({ id: gid, title: str(g.title) || gid, about: str(g.about) });
    }
    suites.push({
      id,
      title: str(s.title) || id,
      about: str(s.about),
      groupField: s.group_field === "skill" ? "skill" : "brief",
      groups,
    });
  }
  const planned: PlannedSlot[] = [];
  for (const p of Array.isArray(doc.planned) ? (doc.planned as Record<string, unknown>[]) : []) {
    const id = str(p?.id);
    if (!id) continue;
    planned.push({
      id,
      suite: str(p.suite),
      group: str(p.group),
      category: str(p.category),
      title: str(p.title) || id,
      pitch: str(p.pitch),
      inputs: Array.isArray(p.inputs) ? (p.inputs as unknown[]).map(str).filter(Boolean) : [],
      voterView: str(p.voter_view),
    });
  }
  return { suites, planned };
}

const firstLine = (m: string) => m.split(String.fromCharCode(10))[0].trim();

export function loadPlan(root: string = tasksDir()): TaskPlan {
  try {
    return parsePlan(fs.readFileSync(path.join(root, "_plan.yaml"), "utf8"));
  } catch (e) {
    // Surface it: a silently empty map would look like "no plan" instead of a typo in the YAML.
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    return { suites: [], planned: [], error: missing ? undefined : `tasks/_plan.yaml: ${firstLine((e as Error).message)}` };
  }
}

/** Slot by id, only while it is still unauthored (no tasks/<id>.md). */
export function openSlot(id: string, root: string = tasksDir()): PlannedSlot | null {
  const slot = loadPlan(root).planned.find((p) => p.id === id);
  if (!slot || fs.existsSync(path.join(root, `${id}.md`))) return null;
  return slot;
}

/** Slot by id regardless of authored state (drives the inputs checklist). */
export function slotById(id: string, root: string = tasksDir()): PlannedSlot | null {
  return loadPlan(root).planned.find((p) => p.id === id) ?? null;
}

/**
 * Lay tasks out by suite and group. A task's suite defaults to creative (as in the
 * harness); a task whose group field is missing or unknown lands in a trailing
 * "Unsorted" column, so every task is always reachable. Planned slots whose task
 * file already exists are not repeated as placeholders.
 */
export function buildMap(plan: TaskPlan, tasks: BenchTask[]): MapSection[] {
  const authored = new Set(tasks.map((t) => t.id));
  const sections: MapSection[] = plan.suites.map((suite) => ({
    suite,
    columns: suite.groups.map((group) => ({ group, tasks: [], slots: [] })),
  }));
  const byId = new Map(sections.map((s) => [s.suite.id, s]));
  const unsorted = (section: MapSection): MapColumn => {
    let col = section.columns.find((c) => c.group.id === "");
    if (!col) {
      col = { group: { id: "", title: "Unsorted", about: "No recognised group field in the frontmatter." }, tasks: [], slots: [] };
      section.columns.push(col);
    }
    return col;
  };
  const place = (section: MapSection, groupId: string): MapColumn =>
    section.columns.find((c) => c.group.id === groupId && groupId !== "") ?? unsorted(section);

  for (const task of tasks) {
    // Archived / calibration tasks are shown in their own sections, not in a brief/skill column.
    if (isRetiredStatus(task.status)) continue;
    let section = byId.get(task.suite || "creative");
    if (!section) {
      // A suite the plan doesn't know still gets a section, so the task stays visible.
      const suite: PlanSuite = { id: task.suite || "creative", title: task.suite || "creative", about: "", groupField: "brief", groups: [] };
      section = { suite, columns: [] };
      byId.set(suite.id, section);
      sections.push(section);
    }
    const key = section.suite.groupField === "skill" ? task.skill : task.brief;
    place(section, key ?? "").tasks.push(task);
  }
  for (const slot of plan.planned) {
    if (authored.has(slot.id)) continue;
    const section = byId.get(slot.suite);
    if (section) place(section, slot.group).slots.push(slot);
  }
  return sections;
}
