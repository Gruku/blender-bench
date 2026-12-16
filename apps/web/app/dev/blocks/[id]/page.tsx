import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import BlockEditor from "@/components/BlockEditor";
import { getBlock } from "@/lib/tasksData";

export const dynamic = "force-dynamic";

export default async function EditBlock({ params }: { params: Promise<{ id: string }> }) {
  if (process.env.BENCH_DEV !== "1") notFound();
  const { id } = await params;
  const block = getBlock(id);
  if (!block) notFound();

  return (
    <>
      <div className="page">
        <Masthead active="tx" />
      </div>

      <div className="sec">
        <div className="ted-strip">
          <span className="name">Edit block: {block.id} [DEV]</span>
        </div>
        <BlockEditor
          isNew={false}
          initial={{
            id: block.id,
            title: block.title,
            version: block.version,
            scope: block.scope,
            defaultPosition: block.defaultPosition,
            body: block.body,
          }}
        />
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
