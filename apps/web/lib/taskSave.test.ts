// User intent: editing task metadata (status, brief…) must not mint a new prompt version; only a changed brief does. Dev write routes need the CSRF header.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { POST } from "@/app/api/dev/tasks/route";
import { POST as assetPost } from "@/app/api/dev/tasks/assets/route";
import { parseTaskFile } from "./tasksData";
import { saveAsset, updateLinks } from "./taskAssets";

const TASK =
  "id: demo-task\ntitle: Demo\ncategory: scene\nsuite: creative\nbrief: spec\ndifficulty: 2\ncapture: stills\nprompt_version: v2\n---\nBody text.\n";

let dir: string;
const saved = { dev: process.env.BENCH_DEV, tasks: process.env.BENCH_TASKS_DIR };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-save-"));
  fs.writeFileSync(path.join(dir, "demo-task.md"), TASK);
  process.env.BENCH_DEV = "1";
  process.env.BENCH_TASKS_DIR = dir;
});
afterEach(() => {
  process.env.BENCH_DEV = saved.dev;
  if (saved.tasks === undefined) delete process.env.BENCH_TASKS_DIR;
  else process.env.BENCH_TASKS_DIR = saved.tasks;
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (body: object, headers: Record<string, string> = { "x-bench-dev": "1" }) =>
  POST(new Request("http://localhost/api/dev/tasks", { method: "POST", headers, body: JSON.stringify(body) }));
const base = { id: "demo-task", title: "Demo", category: "scene", suite: "creative", brief: "spec", difficulty: 2, capture: "stills", prompt: "Body text.", blocks: [] };
const onDisk = () => parseTaskFile(fs.readFileSync(path.join(dir, "demo-task.md"), "utf8"))!;

describe("task save versioning", () => {
  it("keeps the prompt version and writes no snapshot on a metadata-only save", async () => {
    const res = await post({ ...base, status: "archived", base_prompt_version: "v2" });
    expect(res.status).toBe(200);
    expect((await res.json()).prompt_version).toBe("v2");
    expect(onDisk().status).toBe("archived");
    expect(onDisk().extraHeaders?.prompt_version).toBe("v2");
    expect(fs.existsSync(path.join(dir, "_versions"))).toBe(false);
  });
  it("still bumps and archives when the prompt changes", async () => {
    const res = await post({ ...base, prompt: "New body.", base_prompt_version: "v2", prompt_change: "compatible" });
    expect((await res.json()).prompt_version).toBe("v3");
    expect(fs.existsSync(path.join(dir, "_versions", "demo-task", "v2.md"))).toBe(true);
  });
  it("rejects writes without the dev header", async () => {
    expect((await post(base, {})).status).toBe(403);
    const form = new FormData();
    const res = await assetPost(new Request("http://localhost/api/dev/tasks/assets", { method: "POST", body: form }));
    expect(res.status).toBe(403);
  });
});

describe("clear-start", () => {
  it("leaves references unchanged", () => {
    const BLEND = Buffer.concat([Buffer.from("BLENDER-v501"), Buffer.alloc(32)]);
    saveAsset("demo-task", "scene.blend", BLEND, dir);
    updateLinks("demo-task", "scene.blend", "start", dir);
    updateLinks("demo-task", "scene.blend", "clear-start", dir);
    const t = onDisk();
    expect(t.startBlend).toBeUndefined();
    expect(t.references).toEqual(["_assets/demo-task/scene.blend"]);
  });
});

describe("status parsing", () => {
  it("strips a trailing YAML comment", () => {
    const t = parseTaskFile("id: x\nstatus: archived  # old\n---\nb");
    expect(t?.status).toBe("archived");
  });
});

describe("fenced frontmatter + block lists", () => {
  it("parses a leading --- fence and YAML block-list references", () => {
    const t = parseTaskFile("---\nid: x\ncapture: video\nreferences:\n  - _assets/x/a.jpg\n  - _assets/x/b.png\nbrief: open\n---\nbody");
    expect(t?.id).toBe("x");
    expect(t?.references).toEqual(["_assets/x/a.jpg", "_assets/x/b.png"]);
    expect(t?.brief).toBe("open");
    expect(t?.prompt).toBe("body");
  });
});

describe("prompt change judgement (breaking vs compatible)", () => {
  const fm = () => parseTaskFile(fs.readFileSync(path.join(dir, "demo-task.md"), "utf8"))!;
  const edit = { ...base, prompt: "New body.", base_prompt_version: "v2" };

  it("rejects a prompt change with no judgement and writes nothing", async () => {
    const res = await post(edit);
    expect(res.status).toBe(400);
    expect((await res.json()).needs_prompt_change).toBe(true);
    expect(fm().prompt).toBe("Body text.");
    expect(fs.existsSync(path.join(dir, "_versions"))).toBe(false);
    expect((await post({ ...edit, prompt_change: "maybe" })).status).toBe(400);
  });
  it("records a BREAKING change in prompt_breaking", async () => {
    expect((await post({ ...edit, prompt_change: "breaking" })).status).toBe(200);
    expect(fm().extraHeaders?.prompt_version).toBe("v3");
    expect(fm().extraHeaders?.prompt_breaking).toBe("[v3]");
  });
  it("a COMPATIBLE change on a never-judged task writes an explicit empty list", async () => {
    expect((await post({ ...edit, prompt_change: "compatible" })).status).toBe(200);
    expect(fm().extraHeaders?.prompt_breaking).toBe("[]");
  });
  it("leaves prompt_breaking alone for a COMPATIBLE change and keeps earlier entries", async () => {
    fs.writeFileSync(path.join(dir, "demo-task.md"), TASK.replace("prompt_version: v2\n", "prompt_version: v2\nprompt_breaking: [v2]\n"));
    expect((await post({ ...edit, prompt_change: "compatible" })).status).toBe(200);
    expect(fm().extraHeaders?.prompt_version).toBe("v3");
    expect(fm().extraHeaders?.prompt_breaking).toBe("[v2]");
  });
  it("appends to an existing list on a later BREAKING change", async () => {
    fs.writeFileSync(path.join(dir, "demo-task.md"), TASK.replace("prompt_version: v2\n", "prompt_version: v2\nprompt_breaking: [v2]\n"));
    await post({ ...edit, prompt_change: "breaking" });
    expect(fm().extraHeaders?.prompt_breaking).toBe("[v2, v3]");
  });
  it("needs no judgement for a metadata-only save", async () => {
    expect((await post({ ...base, status: "archived", base_prompt_version: "v2" })).status).toBe(200);
  });
});
