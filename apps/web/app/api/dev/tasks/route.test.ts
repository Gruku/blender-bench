// User intent: saving a task from Task Studio writes the `deliverable` header (scene | glb) the way default_view is written:
// a value sets it, "" clears it, omitting it keeps the file's, and a bad value is rejected (or kept only when echoed back).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DEV_WRITE_HEADER } from "@/lib/devWriteHeader";
import { POST } from "./route";

const prev = { dev: process.env.BENCH_DEV, dir: process.env.BENCH_TASKS_DIR };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-tasks-route-"));
process.env.BENCH_DEV = "1";
process.env.BENCH_TASKS_DIR = dir;
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (prev.dev === undefined) delete process.env.BENCH_DEV; else process.env.BENCH_DEV = prev.dev;
  if (prev.dir === undefined) delete process.env.BENCH_TASKS_DIR; else process.env.BENCH_TASKS_DIR = prev.dir;
});

const file = () => path.join(dir, "t1.md");
const base = { id: "t1", title: "T", category: "modeling", difficulty: 2, capture: "stills", prompt: "do it", status: "active" };
const save = (extra: Record<string, unknown> = {}) =>
  POST(new Request("http://x", { method: "POST", headers: { [DEV_WRITE_HEADER]: "1" }, body: JSON.stringify({ ...base, ...extra }) }));
const text = () => fs.readFileSync(file(), "utf8");

beforeEach(() => fs.rmSync(file(), { force: true }));

describe("POST /api/dev/tasks deliverable", () => {
  it("writes glb, and nothing at all for scene-by-default", async () => {
    expect((await save({ deliverable: "glb" })).status).toBe(200);
    expect(text()).toMatch(/^deliverable: glb$/m);
    expect((await save({ deliverable: "" })).status).toBe(200);
    expect(text()).not.toMatch(/deliverable/);
  });

  it("omitting the field keeps what the file declares; an empty string clears it", async () => {
    await save({ deliverable: "glb" });
    await save();
    expect(text()).toMatch(/^deliverable: glb$/m);
    await save({ deliverable: "" });
    expect(text()).not.toMatch(/deliverable/);
  });

  it("rejects a bad value with a 400 and leaves the file alone", async () => {
    await save({ deliverable: "glb" });
    const before = text();
    const res = await save({ deliverable: "mesh" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/deliverable/);
    expect(text()).toBe(before);
  });

  it("keeps a bad value already in the file when the editor echoes it back, and survives an omitted field", async () => {
    fs.writeFileSync(file(), "---\nid: t1\ntitle: T\ncategory: modeling\ndifficulty: 2\ncapture: stills\nprompt_version: v1\ndeliverable: mesh\n---\ndo it\n");
    expect((await save({ deliverable: "mesh" })).status).toBe(200);
    expect(text()).toMatch(/^deliverable: mesh$/m);
    expect((await save()).status).toBe(200);
    expect(text()).toMatch(/^deliverable: mesh$/m);
  });
});
