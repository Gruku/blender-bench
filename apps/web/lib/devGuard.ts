// User intent: dev write routes must reject cross-site "simple" requests; a custom header forces a CORS preflight that other origins fail.
import { NextResponse } from "next/server";
import { DEV_WRITE_HEADER } from "./devWriteHeader";

/** Null when the request carries the dev header; otherwise a 403 response. */
export function devWriteBlocked(req: Request): NextResponse | null {
  if (req.headers.get(DEV_WRITE_HEADER) === "1") return null;
  return NextResponse.json({ error: `missing ${DEV_WRITE_HEADER} header` }, { status: 403 });
}
