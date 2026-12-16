import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import BlockEditor from "@/components/BlockEditor";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — new block [DEV]" };

export default function NewBlock() {
  if (process.env.BENCH_DEV !== "1") notFound();

  return (
    <>
      <div className="page">
        <Masthead active="tx" />
      </div>

      <div className="sec">
        <div className="ted-strip">
          <span className="name">New block [DEV]</span>
        </div>
        <BlockEditor isNew initial={{ id: "", title: "", version: "v1", scope: "selected", defaultPosition: "start", body: "" }} />
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
