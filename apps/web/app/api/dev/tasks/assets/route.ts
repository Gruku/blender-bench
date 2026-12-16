// User intent: dev-only endpoint behind the task editor's reference/start-.blend uploads.
// Gated by BENCH_DEV; writes only under tasks/_assets/<id>/ and never deletes a file.
import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { devWriteBlocked } from "@/lib/devGuard";
import {
  AssetError,
  MAX_BLEND_BYTES,
  assetKind,
  listAssets,
  resolveAssetFile,
  saveAsset,
  updateLinks,
  type LinkAction,
} from "@/lib/taskAssets";

export const dynamic = "force-dynamic";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
const ACTIONS: LinkAction[] = ["link", "unlink", "start", "clear-start"];

const gate = () => (process.env.BENCH_DEV !== "1" ? NextResponse.json({ error: "not found" }, { status: 404 }) : null);

function fail(error: unknown) {
  if (error instanceof AssetError) return NextResponse.json({ error: error.message }, { status: error.status });
  return NextResponse.json({ error: error instanceof Error ? error.message : "asset error" }, { status: 500 });
}

/** List a task's assets (?id=), or serve one image for thumbnails (?id=&file=). */
export async function GET(req: Request) {
  const blocked = gate();
  if (blocked) return blocked;
  const url = new URL(req.url);
  const id = url.searchParams.get("id") ?? "";
  const file = url.searchParams.get("file");
  if (file === null) return NextResponse.json({ assets: listAssets(id) });
  const full = resolveAssetFile(id, file);
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!full || !mime || assetKind(file) !== "image") return NextResponse.json({ error: "not found" }, { status: 404 });
  return new NextResponse(new Uint8Array(fs.readFileSync(full)), {
    headers: { "Content-Type": mime, "Cache-Control": "no-store" },
  });
}

/** Upload one file: multipart form with `id` and `file`. */
export async function POST(req: Request) {
  const blocked = gate() ?? devWriteBlocked(req);
  if (blocked) return blocked;
  // Refuse oversized bodies before buffering them (multipart overhead is small).
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BLEND_BYTES + 1024 * 1024) {
    return NextResponse.json({ error: "upload too large" }, { status: 413 });
  }
  try {
    const form = await req.formData();
    const id = form.get("id");
    const file = form.get("file");
    if (typeof id !== "string" || !(file instanceof File)) {
      return NextResponse.json({ error: "id and file are required" }, { status: 400 });
    }
    const asset = saveAsset(id, file.name, Buffer.from(await file.arrayBuffer()));
    return NextResponse.json({ ok: true, asset, assets: listAssets(id) });
  } catch (error) {
    return fail(error);
  }
}

/** Change what the frontmatter records: { id, file, action: link | unlink | start | clear-start }. */
export async function PUT(req: Request) {
  const blocked = gate() ?? devWriteBlocked(req);
  if (blocked) return blocked;
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const { id, file, action } = body;
    if (typeof id !== "string" || typeof file !== "string" || !ACTIONS.includes(action as LinkAction)) {
      return NextResponse.json({ error: "id, file and a valid action are required" }, { status: 400 });
    }
    return NextResponse.json({ ok: true, assets: updateLinks(id, file, action as LinkAction) });
  } catch (error) {
    return fail(error);
  }
}
