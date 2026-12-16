// User intent: only the embeddable vote widget (/embed/*) may be put in someone else's iframe; every other page of the
// site refuses cross-site framing. Read at request time so BENCH_EMBED_ANCESTORS can change without a rebuild.
import { NextResponse, type NextRequest } from "next/server";
import { framingHeaders } from "@/lib/embed";

export function middleware(req: NextRequest) {
  const res = NextResponse.next();
  for (const [k, v] of Object.entries(framingHeaders(req.nextUrl.pathname, process.env.BENCH_EMBED_ANCESTORS))) {
    res.headers.set(k, v);
  }
  return res;
}

// Documents only: static assets, image optimisation and the JSON/asset API need no framing policy.
export const config = { matcher: ["/((?!_next/|api/|decoders/|favicon\\.ico).*)"] };
