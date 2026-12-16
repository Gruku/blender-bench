import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GET } from "./route";

const prev = process.env.BENCH_TASKS_DIR;
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-asset-"));
  fs.mkdirSync(path.join(dir, "_assets", "demo"), { recursive: true });
  fs.writeFileSync(path.join(dir, "demo.md"), "id: demo\ntitle: Demo\ncapture: image\nreferences: [_assets/demo/ref.png, _assets/demo/start.blend]\n---\nbody\n");
  fs.writeFileSync(path.join(dir, "_assets", "demo", "ref.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(dir, "_assets", "demo", "other.png"), "x");
  fs.writeFileSync(path.join(dir, "_assets", "demo", "start.blend"), "BLENDER");
  fs.writeFileSync(path.join(dir, "secret.md"), "id: secret\n---\n");
  process.env.BENCH_TASKS_DIR = dir;
});
afterAll(() => {
  if (prev === undefined) delete process.env.BENCH_TASKS_DIR;
  else process.env.BENCH_TASKS_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = (task: string, p: string[]) => GET(new Request("http://x"), { params: Promise.resolve({ task, path: p }) });

describe("task-asset route", () => {
  it("serves a listed reference image", async () => {
    const res = await call("demo", ["_assets", "demo", "ref.png"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });
  it("404s an unlisted file", async () => {
    expect((await call("demo", ["_assets", "demo", "other.png"])).status).toBe(404);
  });
  it("404s a listed non-image (.blend)", async () => {
    expect((await call("demo", ["_assets", "demo", "start.blend"])).status).toBe(404);
  });
  it("404s traversal and unknown tasks", async () => {
    expect((await call("demo", ["..", "secret.md"])).status).toBe(404);
    expect((await call("demo", ["_assets", "demo", "..", "..", "secret.md"])).status).toBe(404);
    expect((await call("nope", ["_assets", "demo", "ref.png"])).status).toBe(404);
    expect((await call("../demo", ["_assets", "demo", "ref.png"])).status).toBe(404);
  });
});
