import Link from "next/link";
import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import SystemPromptEditor from "@/components/SystemPromptEditor";
import { getCategorySystemPrompts, getSystemPrompt, listTasks } from "@/lib/tasksData";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — system prompt [DEV]" };

export default function DevSystemPromptPage() {
  if (process.env.BENCH_DEV !== "1") notFound();
  const prompt = getSystemPrompt();
  if (!prompt) notFound();
  const categoryPrompts = getCategorySystemPrompts();
  const configured = new Set(categoryPrompts.map(({ category }) => category));
  const coreOnlyCategories = [...new Set(listTasks().map((task) => task.category))]
    .filter((category) => !configured.has(category))
    .sort();
  return <>
    <div className="page"><Masthead active="tx" /></div>
    <div className="sec">
      <div className="ted-strip">
        <span className="name">System prompt: {prompt.id}@{prompt.version} [DEV]</span>
        <Link className="bl-btn" href="/dev/blocks">TEXT BLOCKS</Link>
        <Link className="bl-btn" href="/dev/tasks">TASKS</Link>
      </div>
      <SystemPromptEditor initial={prompt} />
      <div className="ted-strip">
        <span className="name">Category additions</span>
        <span className="hint">Selected automatically from each task&apos;s category.</span>
      </div>
      {categoryPrompts.map(({ category, prompt: categoryPrompt }) =>
        <SystemPromptEditor key={category} initial={categoryPrompt} category={category} />)}
      {coreOnlyCategories.length > 0 && <div className="bl-bw">
        <span className="hint">CORE ONLY — {coreOnlyCategories.join(", ")}</span>
      </div>}
    </div>
    <div className="page"><SiteFooter /></div>
  </>;
}
