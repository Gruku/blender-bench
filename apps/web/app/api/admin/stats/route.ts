import { adminAuthorized, readAnalytics } from "@/lib/analytics";
export const dynamic = "force-dynamic";
let cached: { until: number; promise: ReturnType<typeof readAnalytics> } | undefined;

export async function GET(req: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!adminAuthorized(req.headers.get("authorization"))) return Response.json({ error: "Enter a valid admin token." }, { status: 401, headers });
  try {
    if (!cached || Date.now() >= cached.until) cached = { until: Date.now() + 15_000, promise: readAnalytics() };
    return Response.json(await cached.promise, { headers });
  } catch {
    cached = undefined;
    return Response.json({ error: "Could not read statistics." }, { status: 503, headers });
  }
}
