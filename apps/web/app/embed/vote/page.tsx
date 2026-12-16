// User intent: the blind vote booth, embeddable in an iframe on the operator's portfolio (same pairs and rules as /vote).
import "../embed.css";
import EmbedFrame from "@/components/EmbedFrame";
import VoteBooth from "@/components/VoteBooth";
import { bootstrapPair, bootstrapTasks } from "@/lib/voteBooth";
import { parseEmbedParams } from "@/lib/embed";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — vote", robots: { index: false, follow: false } };

export default async function EmbedVote({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = parseEmbedParams(await searchParams);
  // A pinned task must be a real, votable one; anything else just means "all tasks".
  const pinned = params.task && bootstrapTasks().includes(params.task) ? params.task : undefined;
  const pair = bootstrapPair(pinned);
  return (
    <EmbedFrame params={params}>
      <VoteBooth pair={pair} activeTask={pinned ?? "all"} embed={{ compact: params.compact }} />
    </EmbedFrame>
  );
}
