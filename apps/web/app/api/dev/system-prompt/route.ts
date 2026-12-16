import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  categorySystemPromptPath,
  getCategorySystemPrompt,
  getSystemPrompt,
  serializeSystemPrompt,
  systemPromptPath,
  type SystemPrompt,
} from "@/lib/tasksData";

export const dynamic = "force-dynamic";
const VERSION_RE = /^v[1-9][0-9]*$/;
const CATEGORY_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;

function bad(error: string, status = 400) {
  return NextResponse.json({ error }, { status });
}

export async function POST(request: Request) {
  if (process.env.BENCH_DEV !== "1") return bad("not found", 404);
  let raw: Record<string, unknown>;
  try {
    raw = await request.json();
  } catch {
    return bad("invalid json");
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const category = typeof raw.category === "string" ? raw.category.trim() : null;
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  const body = typeof raw.body === "string" ? raw.body.trim() : "";
  if (!id) return bad("id is required");
  if (category !== null && !CATEGORY_RE.test(category)) return bad("invalid category");
  if (!VERSION_RE.test(version)) return bad("version must look like v1, v2, …");
  if (!body) return bad("system prompt cannot be empty");

  const prompt: SystemPrompt = {
    id,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : id,
    version,
    body,
  };
  const existing = category ? getCategorySystemPrompt(category) : getSystemPrompt();
  if (existing && existing.body !== prompt.body && existing.version === prompt.version) {
    return bad(`system prompt changed — bump version above ${existing.version}`, 409);
  }

  try {
    const target = category ? categorySystemPromptPath(category) : systemPromptPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, serializeSystemPrompt(prompt), "utf8");
  } catch {
    return bad("could not write system prompt", 500);
  }
  return NextResponse.json({ ok: true, id, version, category });
}
