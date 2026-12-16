// User intent: dev page to judge splat_bench variants of one run by eye in the real splat viewer, cameras in sync.
// Full-window tool: no site masthead or footer, so the viewers get the whole screen.
import { notFound } from "next/navigation";
import SplatBenchCompare from "@/components/SplatBenchCompare";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — splat variants [DEV]" };

export default async function DevSplatComparePage({ params }: { params: Promise<{ run: string }> }) {
  if (process.env.BENCH_DEV !== "1") notFound();
  const { run } = await params;
  return <SplatBenchCompare run={decodeURIComponent(run)} />;
}
