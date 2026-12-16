// User intent: the /gallery vote strip deals its own blind pair in the browser (so gallery navigation never re-deals it under a
// held vote), through the same dealer as /vote and the home booth. Names never appear here: the pair carries tokens only.
import { NextResponse } from "next/server";
import { bootstrapPair } from "@/lib/voteBooth";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ pair: bootstrapPair() }, { headers: { "Cache-Control": "no-store" } });
}
