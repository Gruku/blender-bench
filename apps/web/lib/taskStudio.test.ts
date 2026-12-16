// User intent: pin the Task Studio behaviour — brief/skill/references round-trip, the
// suite map layout, and the asset upload rules (safe names, no deletes, frontmatter-only edits).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTaskFile, serializeTask, parseFlowList } from "./tasksData";
import { buildMap, parsePlan, openSlot } from "./taskPlan";
import {
  AssetError,
  applyLinks,
  listAssets,
  sanitizeAssetName,
  saveAsset,
  setHeaderField,
  updateLinks,
} from "./taskAssets";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const BLEND = Buffer.concat([Buffer.from("BLENDER-v501"), Buffer.alloc(32)]);

const TASK = "id: demo-task\ntitle: Demo\ncategory: scene\nbrief: spec\ndifficulty: 2\ncapture: stills\nprompt_version: v1\n---\nBody text.\n";

describe("views round-trip", () => {
  it("parses and re-serializes the views list as a known field", () => {
    const raw = "id: a-b\ntitle: T\ncategory: modeling\ndifficulty: 3\ncapture: stills\nviews: [ortho, wireframe]\n---\nHi\n";
    const t = parseTaskFile(raw)!;
    expect(t.views).toEqual(["ortho", "wireframe"]);
    expect(t.extraHeaders).toBeUndefined();
    expect(serializeTask(t)).toContain("views: [ortho, wireframe]");
  });
});

describe("brief / skill / references round-trip", () => {
  it("parses and serializes the new headers", () => {
    const raw = "id: a-b\ntitle: T\ncategory: modeling\nsuite: pipeline\nskill: nodes\ndifficulty: 3\ncapture: stills\nreferences: [_assets/a-b/x.png, _assets/a-b/y.blend]\nstart_blend: _assets/a-b/y.blend\n---\nHi\n";
    const t = parseTaskFile(raw)!;
    expect(t.skill).toBe("nodes");
    expect(t.references).toEqual(["_assets/a-b/x.png", "_assets/a-b/y.blend"]);
    expect(t.startBlend).toBe("_assets/a-b/y.blend");
    expect(t.extraHeaders).toBeUndefined();
    expect(parseTaskFile(serializeTask(t))).toEqual(t);
  });
  it("parseFlowList tolerates brackets and blanks", () => {
    expect(parseFlowList("[a, b,, c]")).toEqual(["a", "b", "c"]);
    expect(parseFlowList("")).toEqual([]);
  });
});

const PLAN = parsePlan(`
suites:
  - id: creative
    title: Creative
    group_field: brief
    groups: [{id: oneliner, title: One-liner}, {id: spec, title: Spec}]
  - id: pipeline
    title: Production
    group_field: skill
    groups: [{id: nodes, title: Nodes}]
planned:
  - {id: slot-a, suite: pipeline, group: nodes, category: geonodes, title: A, pitch: p, inputs: [x], voter_view: v}
  - {id: done-one, suite: creative, group: spec, category: scene, title: D, pitch: p, inputs: [], voter_view: v}
`);

describe("buildMap", () => {
  const mk = (id: string, extra: Partial<ReturnType<typeof parseTaskFile> & object> = {}) =>
    ({ id, title: id, category: "scene", difficulty: 1, capture: "stills", prompt: "", ...extra }) as never;

  it("groups by brief/skill, sends missing fields to Unsorted, keeps every task", () => {
    const tasks = [
      mk("t1", { brief: "spec" }),
      mk("t2"),
      mk("t3", { suite: "pipeline", skill: "nodes" }),
      mk("t4", { suite: "pipeline", skill: "bogus" }),
      mk("done-one", { brief: "spec" }),
    ];
    const map = buildMap(PLAN, tasks);
    const col = (s: string, g: string) => map.find((m) => m.suite.id === s)!.columns.find((c) => c.group.id === g)!;
    expect(col("creative", "spec").tasks.map((t) => t.id)).toEqual(["t1", "done-one"]);
    expect(col("creative", "").tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(col("pipeline", "nodes").tasks.map((t) => t.id)).toEqual(["t3"]);
    expect(col("pipeline", "").tasks.map((t) => t.id)).toEqual(["t4"]);
    const all = map.flatMap((m) => m.columns.flatMap((c) => c.tasks));
    expect(all).toHaveLength(tasks.length);
  });

  it("shows a planned slot only until its task file exists", () => {
    const slotsOf = (tasks: never[]) => buildMap(PLAN, tasks).flatMap((m) => m.columns.flatMap((c) => c.slots.map((s) => s.id)));
    expect(slotsOf([])).toEqual(["done-one", "slot-a"]);
    expect(slotsOf([mk("done-one", { brief: "spec" })])).toEqual(["slot-a"]);
  });
});

describe("setHeaderField / applyLinks", () => {
  it("changes only the targeted header line and keeps CRLF", () => {
    const crlf = TASK.replace(/\n/g, "\r\n");
    const out = setHeaderField(crlf, "references", "[_assets/x/a.png]");
    expect(out).toBe(crlf.replace("capture: stills\r\n", "capture: stills\r\n").replace("---\r\n", "references: [_assets/x/a.png]\r\n---\r\n"));
    expect(setHeaderField(out, "references", null)).toBe(crlf);
  });
  it("applyLinks writes both headers and clears them", () => {
    const linked = applyLinks(TASK, ["_assets/d/a.blend"], "_assets/d/a.blend");
    expect(parseTaskFile(linked)!.startBlend).toBe("_assets/d/a.blend");
    expect(applyLinks(linked, [], null)).toBe(TASK);
  });
  it("linking an input pins modes to [full] (the harness refuses other modes)", () => {
    const linked = applyLinks(TASK.replace("---\n", "modes: [full, oneshot]\n---\n"), ["_assets/d/a.png"], null);
    expect(linked).toContain("modes: [full]\n");
    expect(linked).not.toContain("oneshot");
  });
});

describe("sanitizeAssetName", () => {
  it("strips paths and unsafe characters", () => {
    expect(sanitizeAssetName("..\\..\\evil/My Photo (1).PNG")).toBe("My-Photo-1-.png");
    expect(sanitizeAssetName("a.b.blend")).toBe("a-b.blend");
  });
  it("rejects other types and empty stems", () => {
    expect(() => sanitizeAssetName("run.exe")).toThrow(AssetError);
    expect(() => sanitizeAssetName(".png")).toThrow(AssetError);
    expect(() => sanitizeAssetName("../")).toThrow(AssetError);
  });
});

describe("saveAsset / updateLinks", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tstudio-"));
    process.env.BENCH_TASKS_DIR = root;
    fs.writeFileSync(path.join(root, "demo-task.md"), TASK);
  });
  afterEach(() => {
    delete process.env.BENCH_TASKS_DIR;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const big = (w: number, h: number) => {
    const b = Buffer.alloc(40);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  it("rejects oversized dimensions and byte sizes", () => {
    expect(() => saveAsset("demo-task", "huge.png", big(9000, 100))).toThrow(/max 8000 px/);
    const heavy = Buffer.concat([big(10, 10), Buffer.alloc(4 * 1024 * 1024)]);
    expect(() => saveAsset("demo-task", "heavy.png", heavy)).toThrow(/too large/);
  });

  it("stores under _assets/<id>/, links it, and never overwrites", () => {
    const a = saveAsset("demo-task", "ref.png", PNG);
    const b = saveAsset("demo-task", "ref.png", PNG);
    expect(a.path).toBe("_assets/demo-task/ref.png");
    expect(b.name).toBe("ref-2.png");
    expect(fs.existsSync(path.join(root, "_assets", "demo-task", "ref.png"))).toBe(true);
    const raw = fs.readFileSync(path.join(root, "demo-task.md"), "utf8");
    expect(parseTaskFile(raw)!.references).toEqual(["_assets/demo-task/ref.png", "_assets/demo-task/ref-2.png"]);
    expect(raw.replace(/references:.*\n/, "").replace("modes: [full]\n", "")).toBe(TASK); // nothing else changed
  });

  it("rejects bad content, oversize and unknown tasks", () => {
    expect(() => saveAsset("demo-task", "x.png", Buffer.from("not a png at all"))).toThrow(/valid/);
    expect(() => saveAsset("demo-task", "x.blend", Buffer.from("nope nope nope nope"))).toThrow(/valid/);
    expect(() => saveAsset("nope-task", "x.png", PNG)).toThrow(/no such task/);
    expect(() => saveAsset("../etc", "x.png", PNG)).toThrow(AssetError);
  });

  it("unlink and start_blend edit frontmatter only; files stay", () => {
    saveAsset("demo-task", "ref.png", PNG);
    saveAsset("demo-task", "scene.blend", BLEND);
    expect(() => updateLinks("demo-task", "ref.png", "start")).toThrow(/blend/);
    updateLinks("demo-task", "scene.blend", "start");
    expect(parseTaskFile(fs.readFileSync(path.join(root, "demo-task.md"), "utf8"))!.startBlend).toBe("_assets/demo-task/scene.blend");
    updateLinks("demo-task", "scene.blend", "unlink");
    const t = parseTaskFile(fs.readFileSync(path.join(root, "demo-task.md"), "utf8"))!;
    expect(t.startBlend).toBeUndefined();
    expect(t.references).toEqual(["_assets/demo-task/ref.png"]);
    const entries = listAssets("demo-task");
    expect(entries.map((e) => [e.name, e.linked])).toEqual([["ref.png", true], ["scene.blend", false]]);
  });

  it("openSlot ignores slots whose task exists", () => {
    fs.writeFileSync(path.join(root, "_plan.yaml"), "planned:\n  - {id: demo-task, suite: creative, group: spec}\n  - {id: fresh-one, suite: creative, group: spec}\n");
    expect(openSlot("demo-task")).toBeNull();
    expect(openSlot("fresh-one")?.id).toBe("fresh-one");
  });
});
