import { notFound, redirect } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import TaskEditor from "@/components/TaskEditor";
import { listBlocks } from "@/lib/tasksData";
import { openSlot } from "@/lib/taskPlan";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — new task [DEV]" };

export default async function NewTask({ searchParams }: { searchParams: Promise<{ slot?: string }> }) {
  if (process.env.BENCH_DEV !== "1") notFound();
  const { slot: slotId } = await searchParams;
  // /dev/tasks/new?slot=<id> prefills from the plan; an already-authored slot opens its task instead.
  const slot = slotId ? openSlot(slotId) : null;
  if (slotId && !slot) redirect(`/dev/tasks/${encodeURIComponent(slotId)}`);
  const pipeline = slot?.suite === "pipeline";

  return (
    <>
      <div className="page">
        <Masthead active="tx" />
      </div>

      <div className="sec">
        <div className="ted-strip">
          <span className="name">New task{slot ? ` from slot: ${slot.id}` : ""} [DEV]</span>
        </div>
        <TaskEditor
          isNew
          availableBlocks={listBlocks()}
          versions={[]}
          slot={slot ? { title: slot.title, pitch: slot.pitch, inputs: slot.inputs, voterView: slot.voterView } : null}
          assets={[]}
          initial={{
            id: slot?.id ?? "",
            title: slot?.title ?? "",
            category: slot?.category ?? "scene",
            difficulty: 1,
            capture: slot?.category === "animation" ? "video" : slot?.category === "geonodes" ? "geonodes" : "stills",
            status: "active",
            prompt: "",
            promptVersion: "v1",
            blocks: [],
            suite: slot?.suite ?? "creative",
            brief: slot && !pipeline ? slot.group : "",
            skill: slot && pipeline ? slot.group : "",
            default_view: "",
            deliverable: "",
          }}
        />
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
