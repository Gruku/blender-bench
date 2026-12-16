// User intent: dev-only save of the shared animate template (tasks/_variants/animate.md); every variant whose brief really
// changes gets its next version, judged BREAKING or COMPATIBLE by the operator, and nothing else is touched.
import { NextResponse } from "next/server";
import { devWriteBlocked } from "@/lib/devGuard";
import { planTemplateSave } from "@/lib/variantSave";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (process.env.BENCH_DEV !== "1") return NextResponse.json({ error: "not found" }, { status: 404 });
  const csrf = devWriteBlocked(req);
  if (csrf) return csrf;
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  if (body.kind !== undefined && body.kind !== "animate") return NextResponse.json({ error: "unknown variant kind" }, { status: 400 });
  try {
    const plan = planTemplateSave(body.body, body.variant_change);
    if ("error" in plan) {
      return NextResponse.json({ error: plan.error, ...(plan.needsVariantChange ? { needs_variant_change: true } : {}) }, { status: 400 });
    }
    plan.write();
    return NextResponse.json({ ok: true, changed: plan.changed });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "could not write template" }, { status: 500 });
  }
}
