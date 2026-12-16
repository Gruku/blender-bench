import { notFound, redirect } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import TaskEditor from "@/components/TaskEditor";
import { taskStatus } from "@/lib/promptCompose";
import { listAssets } from "@/lib/taskAssets";
import { slotById } from "@/lib/taskPlan";
import { getTask, listBlocks, listTaskPromptVersions, loadVariantTemplate, taskPromptVersion } from "@/lib/tasksData";
import { animateSettings, parseVariantId, variantUnavailableReason } from "@/lib/taskVariants";
import type { AnimateInfo } from "@/lib/variantEdit";

export const dynamic = "force-dynamic";

export default async function EditTask({ params }: { params: Promise<{ id: string }> }) {
  if (process.env.BENCH_DEV !== "1") notFound();
  const { id } = await params;
  // A generated variant is edited through its base task (hint, frames, opt-out) and the shared template, never as a file.
  const asVariant = parseVariantId(decodeURIComponent(id));
  if (asVariant) redirect(`/dev/tasks/${asVariant.base}#animate`);
  const task = getTask(id);
  if (!task) notFound();
  const template = loadVariantTemplate();
  const settings = animateSettings(task);
  const animate: AnimateInfo | null = template
    ? {
        // Opting out is the editor's own switch, so it is not a reason to hide the section.
        reason: variantUnavailableReason({ ...task, extraHeaders: { ...task.extraHeaders, animate: "true" } }),
        template,
        base: { id: task.id, title: task.title, status: task.status, capture: task.capture, extraHeaders: task.extraHeaders },
        version: settings.version,
        saved: { enabled: settings.enabled, hint: settings.hint ?? "", frames: settings.frames ? String(settings.frames) : "" },
      }
    : null;

  return (
    <>
      <div className="page">
        <Masthead active="tx" />
      </div>

      <div className="sec">
        <div className="ted-strip">
          <span className="name">Edit: {task.id} [DEV]</span>
        </div>
        <TaskEditor
          isNew={false}
          availableBlocks={listBlocks()}
          versions={listTaskPromptVersions(task.id)}
          assets={listAssets(task.id)}
          animate={animate}
          slot={(() => {
            const slot = slotById(task.id);
            return slot ? { title: slot.title, pitch: slot.pitch, inputs: slot.inputs, voterView: slot.voterView } : null;
          })()}
          initial={{
            id: task.id,
            title: task.title,
            category: task.category,
            difficulty: task.difficulty,
            capture: task.capture,
            status: taskStatus(task),
            prompt: task.prompt,
            promptVersion: taskPromptVersion(task),
            blocks: task.blocks ?? [],
            suite: task.suite ?? "creative",
            brief: task.brief ?? "",
            skill: task.skill ?? "",
            default_view: task.declaredView ?? task.extraHeaders?.default_view ?? "",
            deliverable: task.declaredDeliverable ?? task.extraHeaders?.deliverable ?? "",
          }}
        />
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
