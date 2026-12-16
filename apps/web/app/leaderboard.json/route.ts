// User intent: the ranking as plain data, so an agent can answer "which AI is best at Blender" from the source.
import { defaultBoard, leaderboardData } from "@/lib/agentIndex";

export const dynamic = "force-dynamic";

export function GET() {
  const { rows, decisiveVotes } = defaultBoard();
  return Response.json(leaderboardData(rows, decisiveVotes), { headers: { "Access-Control-Allow-Origin": "*" } });
}
