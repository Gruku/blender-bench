// User intent: the front door for AI agents: what this site is and where its results are.
import { currentLlmsText } from "@/lib/agentIndex";

export const dynamic = "force-dynamic";

export function GET() {
  return new Response(currentLlmsText(), { headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
}
