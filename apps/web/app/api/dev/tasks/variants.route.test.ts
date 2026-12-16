// @vitest-environment node
// User intent: pin how Task Studio saves an animated variant's inputs: only a real change to a variant's composed brief mints its next
// version (judged, archived), a no-op or opt-out save writes no version, and a template edit bumps exactly the variants it changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEV_WRITE_HEADER } from "@/lib/devWriteHeader";
import { POST } from "./route";
import { POST as POST_TEMPLATE } from "./variant-template/route";

const prev = { dev: process.env.BENCH_DEV, dir: process.env.BENCH_TASKS_DIR };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-variant-save-"));
process.env.BENCH_DEV = "1";
process.env.BENCH_TASKS_DIR = dir;
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (prev.dev === undefined) delete process.env.BENCH_DEV; else process.env.BENCH_DEV = prev.dev;
  if (prev.dir === undefined) delete process.env.BENCH_TASKS_DIR; else process.env.BENCH_TASKS_DIR = prev.dir;
});

const TEMPLATE = "---\nkind: animate\ntemplate_version: v1\ncategory: animation\nanimation: {frames: 120, fps: 24}\ncapture: video\nbudget: {tool_calls: 200}\nmodes: [full]\n---\nAnimate your scene \"{base_title}\".\n\n{hint_line}\n\nIt runs {frames} frames at {fps} fps.\n";
const baseFile = (id: string, extra = "") => `---\nid: ${id}\ntitle: Base ${id}\ncategory: modeling\ndifficulty: 2\ncapture: stills\nprompt_version: v1\n${extra}---\nmake a thing\n`;
const taskPath = (id: string) => path.join(dir, `${id}.md`);
const read = (id: string) => fs.readFileSync(taskPath(id), "utf8");
const archive = (id: string, v: string) => path.join(dir, "_versions", `${id}~animate`, `${v}.md`);

beforeEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "_variants"), { recursive: true });
  fs.writeFileSync(path.join(dir, "_variants", "animate.md"), TEMPLATE);
  fs.writeFileSync(taskPath("aa"), baseFile("aa"));
  fs.writeFileSync(taskPath("bb"), baseFile("bb"));
  fs.writeFileSync(taskPath("opt"), baseFile("opt", "animate: false\n"));
});

const saveBase = (id: string, extra: Record<string, unknown> = {}) =>
  POST(new Request("http://x", {
    method: "POST", headers: { [DEV_WRITE_HEADER]: "1" },
    body: JSON.stringify({ id, title: `Base ${id}`, category: "modeling", difficulty: 2, capture: "stills", prompt: "make a thing", status: "active", ...extra }),
  }));
const saveTemplate = (body: string, extra: Record<string, unknown> = {}) =>
  POST_TEMPLATE(new Request("http://x", { method: "POST", headers: { [DEV_WRITE_HEADER]: "1" }, body: JSON.stringify({ body, ...extra }) }));
const templateBody = () => TEMPLATE.split("\n---\n")[1].trim();

describe("a base task's animate hint, frames and opt-out", () => {
  it("a hint edit asks for a judgement, then bumps only that variant and archives its composed v1", async () => {
    const refused = await saveBase("aa", { animate_hint: "the lid opens" });
    expect(refused.status).toBe(400);
    const refusedBody = await refused.json();
    expect(refusedBody, JSON.stringify(refusedBody)).toMatchObject({ needs_variant_change: true });
    expect(read("aa")).not.toMatch(/animate_/);
    expect(fs.existsSync(archive("aa", "v1"))).toBe(false);

    const res = await saveBase("aa", { animate_hint: "the lid opens", variant_change: "breaking" });
    expect(res.status).toBe(200);
    expect((await res.json()).animate_prompt_version).toBe("v2");
    expect(read("aa")).toMatch(/^animate_hint: "the lid opens"$/m);
    expect(read("aa")).toMatch(/^animate_prompt_version: v2$/m);
    expect(read("aa")).toMatch(/^animate_prompt_breaking: \[v2\]$/m);
    // the archived v1 is the brief as it was: no hint line
    const v1 = fs.readFileSync(archive("aa", "v1"), "utf8");
    expect(v1).toMatch(/^prompt_version: v1$/m);
    expect(v1).toContain('Animate your scene "Base aa".');
    expect(v1).not.toContain("the lid opens");
    // the base's own prompt version is untouched, and so is every other task
    expect(read("aa")).toMatch(/^prompt_version: v1$/m);
    expect(read("bb")).toBe(baseFile("bb"));
  });

  it("COMPATIBLE bumps the variant without marking it breaking", async () => {
    await saveBase("aa", { animate_frames: 96, variant_change: "compatible" });
    expect(read("aa")).toMatch(/^animate_frames: 96$/m);
    expect(read("aa")).toMatch(/^animate_prompt_version: v2$/m);
    expect(read("aa")).toMatch(/^animate_prompt_breaking: \[\]$/m);
  });

  it("saving the same hint again, or an unrelated field, bumps nothing", async () => {
    await saveBase("aa", { animate_hint: "the lid opens", variant_change: "breaking" });
    const before = read("aa");
    expect((await saveBase("aa", { animate_hint: "  the lid   opens " })).status).toBe(200);
    expect((await saveBase("aa", { difficulty: 3 })).status).toBe(200);
    expect(read("aa")).toMatch(/^animate_prompt_version: v2$/m);
    expect(read("aa")).toMatch(/^animate_hint: "the lid opens"$/m);
    expect(read("aa").replace(/^difficulty: 3$/m, "difficulty: 2")).toBe(before);
    expect(fs.existsSync(archive("aa", "v2"))).toBe(false);
  });

  it("opting out writes animate: false and mints no version; opting back in removes it", async () => {
    await saveBase("aa", { animate_enabled: false });
    expect(read("aa")).toMatch(/^animate: false$/m);
    expect(read("aa")).not.toMatch(/animate_prompt_version/);
    await saveBase("aa", { animate_enabled: true });
    expect(read("aa")).not.toMatch(/^animate:/m);
  });

  it("a title change alters the composed brief, so it needs the judgement too", async () => {
    const res = await saveBase("aa", { title: "A better name" });
    expect(res.status).toBe(400);
    expect((await res.json()).needs_variant_change).toBe(true);
  });

  it("rejects a bad frame count and clears an override with an empty one", async () => {
    expect((await saveBase("aa", { animate_frames: 0 })).status).toBe(400);
    expect((await saveBase("aa", { animate_frames: "abc" })).status).toBe(400);
    await saveBase("aa", { animate_frames: 96, variant_change: "compatible" });
    await saveBase("aa", { animate_frames: "", variant_change: "compatible" });
    expect(read("aa")).not.toMatch(/animate_frames/);
    expect(read("aa")).toMatch(/^animate_prompt_version: v3$/m);
  });

  it("writes a hint so the harness reads it back: quotes and backslashes cannot break the header", async () => {
    await saveBase("aa", { animate_hint: 'the "lid" opens \\ slowly', variant_change: "breaking" });
    expect(read("aa")).toMatch(/^animate_hint: "the 'lid' opens \/ slowly"$/m);
  });
});

describe("an opted-out task's wording is still versioned", () => {
  it("opt out, edit the hint, opt back in: the variant moved to a new version on the edit, not silently on re-enabling", async () => {
    await saveBase("aa", { animate_enabled: false });
    expect(read("aa")).not.toMatch(/animate_prompt_version/);
    const refused = await saveBase("aa", { animate_enabled: false, animate_hint: "the lid opens" });
    expect(refused.status).toBe(400);
    expect((await refused.json()).needs_variant_change).toBe(true);
    expect((await saveBase("aa", { animate_enabled: false, animate_hint: "the lid opens", variant_change: "breaking" })).status).toBe(200);
    expect(read("aa")).toMatch(/^animate: false$/m);
    expect(read("aa")).toMatch(/^animate_prompt_version: v2$/m);
    expect(read("aa")).toMatch(/^animate_prompt_breaking: \[v2\]$/m);
    expect(fs.readFileSync(archive("aa", "v1"), "utf8")).not.toContain("the lid opens");
    // re-enabling with the same wording changes nothing more
    expect((await saveBase("aa", { animate_enabled: true, animate_hint: "the lid opens" })).status).toBe(200);
    expect(read("aa")).toMatch(/^animate_prompt_version: v2$/m);
    expect(read("aa")).not.toMatch(/^animate:/m);
  });
});

describe("the shared animate template", () => {
  it("a meaning edit bumps every variant it changes (opted-out bases too), archives each, and moves the template version", async () => {
    const edited = templateBody().replace("Animate your scene", "Bring your scene to life");
    const refused = await saveTemplate(edited);
    expect(refused.status).toBe(400);
    expect(fs.readFileSync(path.join(dir, "_variants", "animate.md"), "utf8")).toBe(TEMPLATE);
    const res = await saveTemplate(edited, { variant_change: "breaking" });
    expect(res.status).toBe(200);
    expect((await res.json()).changed.map((c: { id: string }) => c.id).sort()).toEqual(["aa~animate", "bb~animate", "opt~animate"]);
    for (const id of ["aa", "bb", "opt"]) {
      expect(read(id)).toMatch(/^animate_prompt_version: v2$/m);
      expect(read(id)).toMatch(/^animate_prompt_breaking: \[v2\]$/m);
      expect(fs.readFileSync(archive(id, "v1"), "utf8")).toContain("Animate your scene");
    }
    expect(read("opt")).toMatch(/^animate: false$/m); // still opted out
    const tpl = fs.readFileSync(path.join(dir, "_variants", "animate.md"), "utf8");
    expect(tpl).toMatch(/^template_version: v2$/m);
    expect(tpl).toContain("Bring your scene to life");
    expect(tpl.startsWith("---\nkind: animate")).toBe(true);
  });

  it("drops the hint slot: only the variant that has a hint changes", async () => {
    await saveBase("aa", { animate_hint: "the lid opens", variant_change: "compatible" });
    const res = await saveTemplate(templateBody().replace("{hint_line}\n\n", ""), { variant_change: "compatible" });
    expect((await res.json()).changed).toEqual([{ id: "aa~animate", from: "v2", to: "v3" }]);
    expect(read("aa")).toMatch(/^animate_prompt_version: v3$/m);
    expect(read("bb")).toBe(baseFile("bb"));
  });

  it("a whitespace-only save bumps nothing and needs no judgement", async () => {
    const res = await saveTemplate(templateBody().replace("\n\n", "\n\n\n").replace("Animate your", "Animate  your"));
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toEqual([]);
    expect(read("aa")).toBe(baseFile("aa"));
    expect(fs.readFileSync(path.join(dir, "_variants", "animate.md"), "utf8")).toMatch(/^template_version: v1$/m);
    expect(fs.existsSync(path.join(dir, "_versions"))).toBe(false);
  });

  it("a write that fails half way puts every earlier file back and leaves the old template", async () => {
    const edited = templateBody().replace("Animate your scene", "Bring your scene to life");
    const before = { aa: read("aa"), bb: read("bb"), opt: read("opt"), tpl: fs.readFileSync(path.join(dir, "_variants", "animate.md"), "utf8") };
    const real = fs.renameSync;
    let calls = 0;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      calls += 1;
      if (calls === 3) throw new Error("disk says no");
      return real(from, to);
    });
    const res = await saveTemplate(edited, { variant_change: "breaking" });
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/earlier ones were put back/);
    expect({ aa: read("aa"), bb: read("bb"), opt: read("opt") }).toEqual({ aa: before.aa, bb: before.bb, opt: before.opt });
    expect(fs.readFileSync(path.join(dir, "_variants", "animate.md"), "utf8")).toBe(before.tpl);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    // and the same save goes through once the disk behaves
    expect((await saveTemplate(edited, { variant_change: "breaking" })).status).toBe(200);
    expect(read("aa")).toMatch(/^animate_prompt_version: v2$/m);
  });

  it("refuses an empty body", async () => {
    expect((await saveTemplate("  ")).status).toBe(400);
  });
});
