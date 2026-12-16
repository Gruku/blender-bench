import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import SplatInspector from "@/components/SplatInspector";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — splat inspector [DEV]" };

export default async function DevSplatInspectPage({ params }: { params: Promise<{ run: string }> }) {
  if (process.env.BENCH_DEV !== "1") notFound();
  const { run } = await params;
  return (
    <div className="page">
      <Masthead active="splats" />
      <SplatInspector run={decodeURIComponent(run)} />
      <SiteFooter />
    </div>
  );
}
