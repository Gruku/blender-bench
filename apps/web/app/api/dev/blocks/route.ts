import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { getBlock, serializeBlock, blocksDir, TASK_ID_RE, type PromptBlock } from "@/lib/tasksData";

export const dynamic = "force-dynamic";
const VERSION_RE = /^v[1-9][0-9]*$/;

function bad(msg: string) {
  return NextResponse.json({ error: msg }, { status: 400 });
}

/** Dev-only: write a prompt block to `_blocks/<id>.md`. Gated by BENCH_DEV; never deletes. */
export async function POST(req: Request) {
  if (process.env.BENCH_DEV !== "1") {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return bad("invalid json");
  }

  const id = body.id;
  if (typeof id !== "string" || !TASK_ID_RE.test(id)) return bad("invalid id");
  const version = typeof body.version === "string" ? body.version.trim() : "v1";
  if (!VERSION_RE.test(version)) return bad("version must look like v1, v2, …");

  const defaultPosition = body.default_position === "end" ? "end" : "start";
  const scope = body.scope === "all" ? "all" : "selected";
  const block: PromptBlock = {
    id,
    title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : id,
    version,
    scope,
    defaultPosition,
    body: typeof body.body === "string" ? body.body.trim() : "",
  };
  const existing = getBlock(id);
  const promptChanged = existing && (
    existing.body !== block.body ||
    existing.defaultPosition !== block.defaultPosition ||
    existing.scope !== block.scope
  );
  if (promptChanged && existing.version === block.version) {
    return NextResponse.json({ error: `prompt changed — bump version above ${existing.version}` }, { status: 409 });
  }

  try {
    const dir = blocksDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.md`), serializeBlock(block), "utf8");
  } catch {
    return NextResponse.json({ error: "could not write block" }, { status: 500 });
  }

  return NextResponse.json({ ok: true, id });
}
