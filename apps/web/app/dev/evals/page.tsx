import { notFound } from "next/navigation";
import EvalWorkspace from "@/components/EvalWorkspace";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import { animatedTaskIds, videoTaskIds } from "@/lib/tasksData";
import styles from "@/components/EvalWorkspace.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — eval lab [DEV]" };

export default function DevEvalsPage() {
  if (process.env.BENCH_DEV !== "1") notFound();
  // The lab fills the viewport so the matrix actions remain visible. The site
  // footer lives after that viewport-sized shell and is reached by page scroll,
  // outside the matrix's own scrolling region.
  return (
    <>
      <div className={styles.evalShell}>
        <div className="page"><Masthead active="evals" /></div>
        <EvalWorkspace animatedTaskIds={[...animatedTaskIds()]} videoTaskIds={[...videoTaskIds()]} />
      </div>
      <div className="page"><SiteFooter /></div>
    </>
  );
}
