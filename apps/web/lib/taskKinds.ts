// User intent: voters see what kind of task they're judging — one derivation of
// task-type tags from frontmatter, shared by every page (vote, tasks, compare).
import type { BenchTask } from "./promptCompose";

export type TaskKind = { id: string; label: string; hint: string };

const KINDS = {
  reference: { id: "reference", label: "From reference", hint: "Built from reference image(s) — judge how closely it matches the reference." },
  animation: { id: "animation", label: "Animation", hint: "Judge the motion, not just a single frame." },
  open: { id: "open", label: "Free interpretation", hint: "The brief is open — judge the idea and execution." },
  oneliner: { id: "oneliner", label: "One-liner", hint: "A one-line brief — judge how well it fills in the blanks." },
  spec: { id: "spec", label: "Detailed spec", hint: "A detailed spec — judge how faithfully it follows the requirements." },
  variant: { id: "variant", label: "Animated from its own scene", hint: "Each side animated its own earlier scene. Judge the motion and the film, not the scene alone." },
  continues: { id: "continues", label: "Continues earlier task", hint: "Starts from an earlier task's result — judge the continuation." },
} satisfies Record<string, TaskKind>;

type KindSource = Pick<BenchTask, "references" | "capture" | "brief" | "extraHeaders"> & { variant?: BenchTask["variant"] };

/** True for a task judged on motion: `capture: video` or an `animation:` header. The one definition every page uses. */
export function isAnimatedTask(task: (Pick<BenchTask, "capture" | "extraHeaders"> & { variant?: BenchTask["variant"] }) | null | undefined): boolean {
  return !!task && (!!task.variant || task.capture === "video" || "animation" in (task.extraHeaders ?? {}));
}

/** Ordered task-type tags derived from frontmatter. Pure and client-safe. */
export function taskKinds(task: KindSource | null | undefined): TaskKind[] {
  if (!task) return [];
  const extra = task.extraHeaders ?? {};
  const out: TaskKind[] = [];
  if (task.references?.length) out.push(KINDS.reference);
  if (isAnimatedTask(task)) out.push(KINDS.animation);
  if (task.brief === "open") out.push(KINDS.open);
  else if (task.brief === "oneliner") out.push(KINDS.oneliner);
  else if (task.brief === "spec") out.push(KINDS.spec);
  // A variant is a chained task too, but its own tag says it better than "continues earlier task".
  if (task.variant) out.push(KINDS.variant);
  else if ("depends_on" in extra) out.push(KINDS.continues);
  return out;
}
