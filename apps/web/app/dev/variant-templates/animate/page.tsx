// User intent: the one dev page for the wording shared by every animated version, reached from Task Studio.
import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import VariantTemplateEditor from "@/components/VariantTemplateEditor";
import { animateSettings, hasVariant } from "@/lib/taskVariants";
import { listTasks, loadVariantTemplate } from "@/lib/tasksData";
import { asEnabled } from "@/lib/variantEdit";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — animated version template [DEV]" };

export default function AnimateTemplatePage() {
  if (process.env.BENCH_DEV !== "1") notFound();
  const template = loadVariantTemplate();
  if (!template) notFound();
  const samples = listTasks()
    .filter((task) => hasVariant(asEnabled(task))) // opted-out tasks are versioned too
    .map((task) => ({
      id: task.id,
      title: task.title,
      extraHeaders: task.extraHeaders ?? {},
      status: task.status,
      capture: task.capture,
      hint: animateSettings(task).hint,
      version: animateSettings(task).version,
    }));
  return (
    <>
      <div className="page"><Masthead active="tx" /></div>
      <div className="sec">
        <div className="ted-strip"><span className="name">Edit: animated version template {template.version} [DEV]</span></div>
        <VariantTemplateEditor template={template} samples={samples} />
      </div>
      <div className="page"><SiteFooter /></div>
    </>
  );
}
