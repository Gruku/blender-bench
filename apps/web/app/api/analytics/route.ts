import { parseVisit, recordVisit } from "@/lib/analytics";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const reply = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
  if (!process.env.BENCH_ADMIN_TOKEN || process.env.BENCH_ADMIN_TOKEN.length < 32) return reply(204);
  // Reverse proxies may give Next an internal request URL. Compare against the
  // configured public origin instead of trusting client-forwarded headers.
  const origin = process.env.BENCH_SITE_ORIGIN || new URL(req.url).origin;
  if (req.headers.get("origin") !== origin) return reply(403);
  if (req.headers.get("dnt") === "1" || req.headers.get("sec-gpc") === "1" || /bot|crawl|spider|preview|headless/i.test(req.headers.get("user-agent") ?? "")) return reply(204);
  // Bound actual bytes, including chunked requests without Content-Length.
  const reader = req.body?.getReader();
  if (!reader) return reply(400);
  let text = "";
  let size = 0;
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) { await reader.cancel(); return reply(413); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    let value: unknown;
    try { value = JSON.parse(text); } catch { return reply(400); }
    const event = parseVisit(value, origin);
    if (!event) return reply(400);
    return reply(await recordVisit(event) ? 204 : 429);
  } catch { return reply(503); }
}
