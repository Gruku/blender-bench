import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import SplatRelease from "@/components/SplatRelease";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — splats release [DEV]" };

export default function DevSplatsPage() {
  if (process.env.BENCH_DEV !== "1") notFound();
  return (
    <div className="page">
      <Masthead active="splats" />
      <SplatRelease />
      <SiteFooter />
    </div>
  );
}
