import { describe, it, expect, vi } from "vitest";
import { taskCapturesVideo, taskDeliverable } from "./autoView";
import captureCases from "./__fixtures__/taskCapturesVideoCases.json";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseTaskFile,
  resolveDefaultView,
  loadDefaultViewTable,
  listTasks,
  getTask,
  runsForTask,
  latestRunsByContestant,
  serializeTask,
  unpairableTaskIds,
  animatedTaskIds,
  videoTaskIds,
  archiveTaskPromptVersion,
  listTaskPromptVersions,
  nextPromptVersion,
  serializeTaskPromptVersion,
  parseTaskPromptVersionFile,
  taskPromptVersion,
  taskPromptJudged,
  taskPromptBreaking,
  listBlocks,
  getBlock,
  getSystemPrompt,
  getCategorySystemPrompt,
  getCategorySystemPrompts,
  parseSystemPromptFile,
  serializeSystemPrompt,
  composePrompt,
  TASK_ID_RE,
  type BenchTask,
  type PromptBlock,
} from "./tasksData";

const TASKS_FIXTURE = fileURLToPath(new URL("./__fixtures__/tasks", import.meta.url));
const RUNS_FIXTURE = fileURLToPath(new URL("./__fixtures__/runs", import.meta.url));
const RUNS_FMT_FIXTURE = fileURLToPath(new URL("./__fixtures__/runs-fmt", import.meta.url));

const CABIN = `id: cabin-pond
title: Wooden cabin by a pond
category: scene
difficulty: 2
capture: stills
---
A warm wooden cabin beside a pond, with a stone chimney, a small dock, and a few trees.
`;

describe("parseTaskFile", () => {
  it("parses the real cabin-pond shape", () => {
    expect(parseTaskFile(CABIN)).toEqual({
      id: "cabin-pond",
      defaultView: "3d",
      title: "Wooden cabin by a pond",
      category: "scene",
      difficulty: 2,
      capture: "stills",
      prompt: "A warm wooden cabin beside a pond, with a stone chimney, a small dock, and a few trees.",
    });
  });

  it("tolerates missing keys and keeps budget", () => {
    const t = parseTaskFile("id: mini\ndifficulty: 1\nbudget: {tool_calls: 5}\n---\nCube.")!;
    expect(t.id).toBe("mini");
    expect(t.title).toBe("mini"); // falls back to id
    expect(t.category).toBe("");
    expect(t.difficulty).toBe(1);
    expect(t.budget).toBe("{tool_calls: 5}");
    expect(t.prompt).toBe("Cube.");
  });

  it("splits only on the FIRST separator; later --- stays in the body", () => {
    const t = parseTaskFile("id: x\n---\nline one\n---\nline two")!;
    expect(t.prompt).toBe("line one\n---\nline two");
  });

  it("returns null when there is no separator or no id", () => {
    expect(parseTaskFile("id: x\nno separator here")).toBeNull();
    expect(parseTaskFile("title: no id\n---\nbody")).toBeNull();
  });

  it("defaults a non-numeric difficulty to 0", () => {
    expect(parseTaskFile("id: x\ndifficulty: hard\n---\nb")!.difficulty).toBe(0);
  });

  it("splits a 3d-mode prompt variant off the body", () => {
    const t = parseTaskFile(
      "id: worn-boot\ncategory: modeling\ndifficulty: 3\nmodes: [full, oneshot, 3d]\n---\n" +
        "A worn boot on a studio sweep.\n\n--- 3d ---\n\nA worn boot, judged as geometry.",
    )!;
    expect(t.prompt).toBe("A worn boot on a studio sweep.");
    expect(t.prompt3d).toBe("A worn boot, judged as geometry.");
  });

  it("leaves prompt3d unset when there is no 3d section", () => {
    expect(parseTaskFile(CABIN)!.prompt3d).toBeUndefined();
  });

  it("ignores an empty 3d section rather than setting an empty prompt3d", () => {
    const t = parseTaskFile("id: x\ndifficulty: 1\n---\nBody.\n\n--- 3d ---\n\n")!;
    expect(t.prompt).toBe("Body.");
    expect(t.prompt3d).toBeUndefined();
  });
});

describe("listTasks / getTask (fixture fs)", () => {
  it("lists parseable tasks, skips the broken one, sorts by difficulty", () => {
    const tasks = listTasks(TASKS_FIXTURE);
    expect(tasks.map((t) => t.id)).toEqual(["mini", "demo-scene"]);
  });

  it("gets a task by id and preserves a --- inside its body", () => {
    const t = getTask("demo-scene", TASKS_FIXTURE)!;
    expect(t.title).toBe("A demo scene");
    expect(t.prompt).toContain("\n---\n");
  });

  it("returns null for malformed ids and missing files", () => {
    expect(getTask("../secret", TASKS_FIXTURE)).toBeNull();
    expect(getTask("nope", TASKS_FIXTURE)).toBeNull();
    expect(getTask("broken", TASKS_FIXTURE)).toBeNull();
  });
});

describe("animatedTaskIds", () => {
  const task = (id: string, extra: string) => `id: ${id}\ntitle: ${id}\ncategory: scene\ndifficulty: 2\n${extra}\n---\nbody\n`;

  it("flags tasks with capture: video or an animation block, from the same parser", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anim-ids-"));
    try {
      fs.writeFileSync(path.join(dir, "still.md"), task("still", "capture: stills"));
      fs.writeFileSync(path.join(dir, "vid.md"), task("vid", "capture: video"));
      fs.writeFileSync(path.join(dir, "anim.md"), task("anim", "capture: stills\nanimation: {frames: 72, fps: 24}"));
      expect([...animatedTaskIds(dir)].sort()).toEqual(["anim", "vid"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is empty when no task is animated", () => {
    expect(animatedTaskIds(TASKS_FIXTURE).size).toBe(0);
  });
});

describe("runsForTask", () => {
  it("cross-refs runs by task id", () => {
    const runs = runsForTask("demo-scene", RUNS_FIXTURE);
    expect(runs.length).toBe(3);
    expect(runs.every((r) => r.task === "demo-scene")).toBe(true);
  });
});

describe("latestRunsByContestant", () => {
  it("groups runs by canonical contestant, newest-first, collapsing slug variants", () => {
    const groups = latestRunsByContestant("smoke-cube", RUNS_FMT_FIXTURE);

    // One entry per contestant, ordered by each contestant's newest run.
    expect(groups.map((g) => g.contestant)).toEqual(["glm-5.2", "sonnet-5", "sonnet-5/think-low"]);

    // The old (`glm-5.2/raw` metrics slug) and new (no-metrics flattened) glm
    // runs collapse into a single contestant, newest run first.
    const glm = groups.find((g) => g.contestant === "glm-5.2")!;
    expect(glm.runs.map((r) => r.stamp)).toEqual(["20260101-000600", "20260101-000300"]);
    expect(glm.runs.map((r) => r.round)).toEqual([2, 1]);

    // Distinct reasoning configs stay distinct contestants.
    expect(groups.find((g) => g.contestant === "sonnet-5")!.runs).toHaveLength(1);
    expect(groups.find((g) => g.contestant === "sonnet-5/think-low")!.runs).toHaveLength(1);
  });

  it("returns [] for a task with no runs", () => {
    expect(latestRunsByContestant("nonexistent", RUNS_FMT_FIXTURE)).toEqual([]);
  });
});

describe("serializeTask / TASK_ID_RE", () => {
  it("preserves suite and uninterpreted headers through a round-trip", () => {
    const raw = [
      "id: loader-ring",
      "title: Seamless looping loader ring",
      "category: animation",
      "suite: creative",
      "difficulty: 3",
      "rigidity: 3",
      "prompt_version: v1",
      "capture: video",
      "animation: {frames: 90, fps: 30}",
      "budget: {tool_calls: 100}",
      "---",
      "A loading indicator.",
      "",
    ].join("\n");
    const t = parseTaskFile(raw)!;
    expect(t.suite).toBe("creative");
    expect(t.extraHeaders).toEqual({
      rigidity: "3",
      prompt_version: "v1",
      animation: "{frames: 90, fps: 30}",
    });
    // A serialize→parse round-trip loses nothing the harness cares about.
    expect(parseTaskFile(serializeTask(t))).toEqual(t);
  });

  it("round-trips through parseTaskFile", () => {
    const t: BenchTask = {
      id: "my-task", defaultView: "3d",
      title: "My **markdown** task",
      category: "scene",
      difficulty: 3,
      capture: "stills",
      prompt: "# Heading\n\n- one\n- two\n\nSome `code` and a paragraph.",
    };
    expect(parseTaskFile(serializeTask(t))).toEqual(t);
  });

  it("round-trips a task carrying budget", () => {
    const t: BenchTask = {
      id: "mini", defaultView: "3d",
      title: "mini",
      category: "modeling",
      difficulty: 1,
      capture: "stills",
      budget: "{tool_calls: 5}",
      prompt: "Do the thing.",
    };
    expect(parseTaskFile(serializeTask(t))).toEqual(t);
  });

  it("accepts valid slugs and rejects traversal / bad ids", () => {
    expect(TASK_ID_RE.test("cabin-pond")).toBe(true);
    expect(TASK_ID_RE.test("smoke-cube")).toBe(true);
    expect(TASK_ID_RE.test("../evil")).toBe(false);
    expect(TASK_ID_RE.test("Bad_Id")).toBe(false);
    expect(TASK_ID_RE.test("a")).toBe(false); // too short
    expect(TASK_ID_RE.test("has space")).toBe(false);
  });

  it("round-trips a task carrying a 3d-mode prompt variant", () => {
    const t: BenchTask = {
      id: "worn-boot", defaultView: "3d",
      title: "Worn boot",
      category: "modeling",
      difficulty: 3,
      capture: "stills",
      prompt: "A worn boot on a studio sweep.",
      prompt3d: "A worn boot, judged as geometry from every angle.",
    };
    const round = parseTaskFile(serializeTask(t))!;
    expect(round).toEqual(t);
    // The canonical serialized form keeps the exact `--- 3d ---` marker.
    expect(serializeTask(t)).toContain("\n\n--- 3d ---\n\n");
  });

  it("round-trips a task carrying blocks", () => {
    const t: BenchTask = {
      id: "with-blocks", defaultView: "3d",
      title: "with-blocks",
      category: "scene",
      difficulty: 2,
      capture: "stills",
      blocks: [{ id: "scene-hygiene" }, { id: "done-protocol", position: "end" }],
      prompt: "Body here.",
    };
    expect(parseTaskFile(serializeTask(t))).toEqual(t);
  });
});

describe("prompt version history", () => {
  it("archives immutable bodies and lists the latest version first", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-task-versions-"));
    try {
      const current = parseTaskFile([
        "id: demo-task",
        "title: Demo task",
        "category: scene",
        "difficulty: 2",
        "capture: stills",
        "prompt_version: v2",
        "---",
        "Current body.",
      ].join("\n"))!;
      fs.writeFileSync(path.join(root, "demo-task.md"), serializeTask(current), "utf8");
      const historyDir = path.join(root, "_versions", "demo-task");
      fs.mkdirSync(historyDir, { recursive: true });
      fs.writeFileSync(path.join(historyDir, "v1.md"), serializeTaskPromptVersion("v1", "Old body."), "utf8");

      archiveTaskPromptVersion(current, root);
      expect(taskPromptVersion(current)).toBe("v2");
      expect(nextPromptVersion("v2")).toBe("v3");
      expect(listTaskPromptVersions("demo-task", root)).toEqual([
        { version: "v2", prompt: "Current body.", latest: true },
        { version: "v1", prompt: "Old body.", latest: false },
      ]);
      expect(() => archiveTaskPromptVersion(current, root)).not.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("prompt blocks (fixture fs)", () => {
  it("lists and gets blocks from _blocks/, and excludes them from listTasks", () => {
    const blocks = listBlocks(TASKS_FIXTURE);
    expect(blocks.map((b) => b.id)).toEqual(["done-protocol", "scene-hygiene"]);
    expect(getBlock("done-protocol", TASKS_FIXTURE)?.defaultPosition).toBe("end");
    expect(getBlock("done-protocol", TASKS_FIXTURE)?.version).toBe("v1");
    expect(getBlock("done-protocol", TASKS_FIXTURE)?.scope).toBe("selected");
    // _blocks/ must not leak into the task list
    expect(listTasks(TASKS_FIXTURE).map((t) => t.id)).toEqual(["mini", "demo-scene"]);
    expect(getBlock("../evil", TASKS_FIXTURE)).toBeNull();
  });
});

describe("system prompt", () => {
  it("loads the versioned shared prompt and round-trips it", () => {
    const prompt = getSystemPrompt(TASKS_FIXTURE)!;
    expect(prompt.id).toBe("blender-bench");
    expect(prompt.version).toBe("v4");
    expect(parseSystemPromptFile(serializeSystemPrompt(prompt))).toEqual(prompt);
    expect(getCategorySystemPrompt("animation", TASKS_FIXTURE)?.version).toBe("v2");
    expect(getCategorySystemPrompts(TASKS_FIXTURE).map(({ category }) => category)).toEqual(["animation"]);
    expect(getCategorySystemPrompt("../evil", TASKS_FIXTURE)).toBeNull();
  });
});

describe("composePrompt", () => {
  const hygiene: PromptBlock = { id: "scene-hygiene", title: "SH", version: "v1", scope: "selected", defaultPosition: "start", body: "TIDY" };
  const done: PromptBlock = { id: "done-protocol", title: "DP", version: "v2", scope: "selected", defaultPosition: "end", body: "SAY DONE" };
  const zeta: PromptBlock = { id: "zeta", title: "Z", version: "v1", scope: "selected", defaultPosition: "start", body: "ZED" };
  const globalOpen: PromptBlock = { id: "build-request-open", title: "Open", version: "v3", scope: "all", defaultPosition: "start", body: "<build_request>" };
  const globalClose: PromptBlock = { id: "build-request-close", title: "Close", version: "v1", scope: "all", defaultPosition: "end", body: "</build_request>" };

  function task(over: Partial<BenchTask>): BenchTask {
    return { id: "t", title: "t", category: "", difficulty: 1, capture: "stills", prompt: "BODY", ...over };
  }

  it("orders start blocks (alpha) + body + end blocks (alpha), using defaults", () => {
    const t = task({ blocks: [{ id: "done-protocol" }, { id: "zeta" }, { id: "scene-hygiene" }] });
    const { text, segments } = composePrompt(t, [hygiene, done, zeta]);
    // start group sorted alpha: scene-hygiene, zeta; then body; then end: done-protocol
    expect(segments.map((s) => (s.kind === "block" ? s.id : s.kind))).toEqual([
      "scene-hygiene",
      "zeta",
      "body",
      "done-protocol",
    ]);
    expect(text).toBe("TIDY\n\nZED\n\nBODY\n\nSAY DONE");
  });

  it("honors an explicit @position override of the default", () => {
    const t = task({ blocks: [{ id: "scene-hygiene", position: "end" }] });
    const { segments } = composePrompt(t, [hygiene]);
    expect(segments).toEqual([
      { kind: "body", text: "BODY" },
      { kind: "block", id: "scene-hygiene", version: "v1", scope: "selected", position: "end", text: "TIDY" },
    ]);
  });

  it("emits a warning segment for an unknown block without altering order", () => {
    const t = task({ blocks: [{ id: "ghost" }, { id: "scene-hygiene" }] });
    const { text, segments } = composePrompt(t, [hygiene]);
    expect(segments[0]).toEqual({ kind: "warning", id: "ghost", text: 'unknown block "ghost" — skipped' });
    expect(text).toBe("TIDY\n\nBODY");
  });

  it("passes a blocks-less task straight through as one body segment", () => {
    const { text, segments } = composePrompt(task({}), []);
    expect(text).toBe("BODY");
    expect(segments).toEqual([{ kind: "body", text: "BODY" }]);
  });

  it("wraps every task with global blocks without task-local refs", () => {
    const { text, segments } = composePrompt(task({}), [globalOpen, globalClose]);
    expect(text).toBe("<build_request>\n\nBODY\n\n</build_request>");
    expect(segments.map((segment) => segment.kind === "block" ? `${segment.id}@${segment.version}` : segment.kind)).toEqual([
      "build-request-open@v3",
      "body",
      "build-request-close@v1",
    ]);
  });
});

describe("prompt version history with 3d variants", () => {
  it("serializes and parses the 3d variant in an archived version", () => {
    const raw = serializeTaskPromptVersion("v2", "base brief", "3d brief");
    const parsed = parseTaskPromptVersionFile(raw);
    expect(parsed).toEqual({ version: "v2", prompt: "base brief", prompt3d: "3d brief" });
  });

  it("omits the 3d section when the task has none", () => {
    const raw = serializeTaskPromptVersion("v2", "base brief");
    expect(raw).not.toContain("--- 3d ---");
    expect(parseTaskPromptVersionFile(raw)).toEqual({ version: "v2", prompt: "base brief" });
  });
});

describe("task status", () => {
  const base = "id: t\ntitle: T\ncategory: scene\ndifficulty: 1\ncapture: stills\n";
  it("parses archived/calibration, defaults to active, ignores junk", () => {
    expect(parseTaskFile(`${base}status: archived\n---\nx`)?.status).toBe("archived");
    expect(parseTaskFile(`${base}status: calibration\n---\nx`)?.status).toBe("calibration");
    expect(parseTaskFile(`${base}---\nx`)?.status).toBeUndefined();
    expect(parseTaskFile(`${base}status: bogus\n---\nx`)?.status).toBeUndefined();
  });
  it("round-trips status through serializeTask without leaking into extraHeaders", () => {
    const t = parseTaskFile(`${base}status: archived\n---\nx`)!;
    expect(t.extraHeaders?.status).toBeUndefined();
    expect(serializeTask(t)).toContain("status: archived");
    expect(serializeTask({ ...t, status: "active" })).not.toContain("status:");
  });
  it("lists unpairable task ids from the real tasks dir", () => {
    const ids = unpairableTaskIds();
    expect(ids.has("wave-grid")).toBe(true);
    expect(ids.has("smoke-cube")).toBe(true);
    expect(ids.has("cabin-pond")).toBe(false);
  });
});

describe("taskCapturesVideo (video tasks skip the splat vote gate)", () => {
  it("videoTaskIds lists the video tasks and their animate variants, for the Eval Lab OUTPUTS line", () => {
    const ids = videoTaskIds(fileURLToPath(new URL("../../../tasks", import.meta.url)));
    for (const id of ["squirrel-feeder", "rainbow-hammer", "pigeon-unveiling"]) expect(ids.has(id), id).toBe(true);
    expect(ids.has("abandoned-village")).toBe(false);
  });
  const table = loadDefaultViewTable(fileURLToPath(new URL("../../../tasks", import.meta.url)));
  it("matches the harness's outputs_for on the pinned task-file cases", () => {
    for (const c of captureCases) {
      const text = `---\nid: a\ntitle: A\n${c.headers.join("\n")}\n---\nbody`;
      expect(taskCapturesVideo(parseTaskFile(text, table)), c.name).toBe(c.capturesVideo);
    }
  });
  it("reads the real video tasks as video and a plain scene task as not", () => {
    const read = (id: string) => parseTaskFile(fs.readFileSync(fileURLToPath(new URL(`../../../tasks/${id}.md`, import.meta.url)), "utf8"), table);
    for (const id of ["squirrel-feeder", "rainbow-hammer", "black-hole-collapse", "otter-shake", "pigeon-unveiling"]) expect(taskCapturesVideo(read(id)), id).toBe(true);
    expect(taskCapturesVideo(read("abandoned-village"))).toBe(false);
    expect(taskCapturesVideo(null)).toBe(false);
  });
});

describe("deliverable (AUTO view policy)", () => {
  const table = loadDefaultViewTable(fileURLToPath(new URL("../../../tasks", import.meta.url)));
  it("defaults to scene (undeclared) and reads glb in both header forms", () => {
    const none = parseTaskFile("---\nid: a\ncategory: modeling\n---\nb", table)!;
    expect(taskDeliverable(none)).toBe("scene");
    expect(none.declaredDeliverable).toBeUndefined();
    for (const text of ["id: a\ncategory: modeling\ndeliverable: glb\n---\nb", "---\nid: a\ncategory: modeling\ndeliverable: GLB\n---\nb"]) {
      const t = parseTaskFile(text, table)!;
      expect(taskDeliverable(t)).toBe("glb");
      expect(t.declaredDeliverable).toBe("glb");
      expect(t.extraHeaders).toBeUndefined();
    }
  });
  it("round-trips only a declared value, and keeps an unknown value as an extra header instead of dropping it", () => {
    const t = parseTaskFile("---\nid: a\ncategory: modeling\ndeliverable: glb\n---\nb", table)!;
    expect(serializeTask(t)).toContain("deliverable: glb");
    expect(serializeTask(parseTaskFile("---\nid: a\ncategory: modeling\n---\nb", table)!)).not.toContain("deliverable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = parseTaskFile("---\nid: a\ncategory: modeling\ndeliverable: mesh\n---\nb", table)!;
    expect(taskDeliverable(bad)).toBe("scene");
    expect(serializeTask(bad)).toContain("deliverable: mesh");
    warn.mockRestore();
  });
  it("the spectral scanner, which asks for a self-contained .glb, declares it", () => {
    const text = fs.readFileSync(fileURLToPath(new URL("../../../tasks/spectral-scanner.md", import.meta.url)), "utf8");
    expect(taskDeliverable(parseTaskFile(text, table))).toBe("glb");
  });
});

describe("default_view", () => {
  const repoTasks = fileURLToPath(new URL("../../../tasks", import.meta.url));
  const table = loadDefaultViewTable(repoTasks);
  const cases = JSON.parse(
    fs.readFileSync(fileURLToPath(new URL("./__fixtures__/defaultViewCases.json", import.meta.url)), "utf8"),
  ) as Array<{ capture: string; category: string; declared: "2d" | "3d" | null; expect: string }>;

  it("resolves the same answers as the harness for the shared fixtures", () => {
    for (const c of cases) expect(resolveDefaultView(table, c.capture, c.category, c.declared)).toBe(c.expect);
  });
  it("parses both header forms (bare and --- fenced) and honours a declared view", () => {
    const bare = parseTaskFile("id: a\ncategory: scene\ncapture: stills\ndefault_view: 2d\n---\nb", table)!;
    const fenced = parseTaskFile("---\nid: a\ncategory: scene\ncapture: stills\ndefault_view: 2d\n---\nb", table)!;
    for (const t of [bare, fenced]) {
      expect(t.defaultView).toBe("2d");
      expect(t.declaredView).toBe("2d");
      expect(t.extraHeaders).toBeUndefined();
    }
    const inferred = parseTaskFile("---\nid: a\ncategory: npr\ncapture: stills\n---\nb", table)!;
    expect(inferred.defaultView).toBe("2d");
    expect(inferred.declaredView).toBeUndefined();
    expect(parseTaskFile("---\nid: a\ncategory: modeling\n---\nb", table)!.defaultView).toBe("3d");
  });
  it("round-trips only a declared view through serializeTask", () => {
    const t = parseTaskFile("id: a\ncategory: scene\ndefault_view: 2d\n---\nb", table)!;
    expect(serializeTask(t)).toContain("default_view: 2d");
    const u = parseTaskFile("id: a\ncategory: npr\n---\nb", table)!;
    expect(serializeTask(u)).not.toContain("default_view");
  });
});


describe("default_view wiring and validation", () => {
  it("listTasks and getTask resolve through the table in the tasks dir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-"));
    fs.writeFileSync(path.join(dir, "_default_views.json"), JSON.stringify({ category: { scene: "2d" }, fallback: "3d" }));
    fs.writeFileSync(path.join(dir, "a.md"), "id: a\ncategory: scene\ndifficulty: 1\n---\nb");
    fs.writeFileSync(path.join(dir, "b.md"), "id: b\ncategory: modeling\ndifficulty: 2\n---\nb");
    expect(listTasks(dir).map((t) => [t.id, t.defaultView])).toEqual([["a", "2d"], ["b", "3d"]]);
    expect(getTask("a", dir)!.defaultView).toBe("2d");
  });
  it("every non-archived task in tasks/ resolves to 2d or 3d", () => {
    const root = fileURLToPath(new URL("../../../tasks", import.meta.url));
    const tasks = listTasks(root).filter((t) => t.status !== "archived");
    expect(tasks.length).toBeGreaterThan(5);
    for (const t of tasks) expect(["2d", "3d"]).toContain(t.defaultView);
  });
  it("keeps an invalid declared view visible and round-trippable, and warns", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = parseTaskFile("id: a\ncategory: scene\ndefault_view: flat\n---\nb")!;
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(t.declaredView).toBeUndefined();
    expect(t.extraHeaders?.default_view).toBe("flat");
    expect(serializeTask(t)).toContain("default_view: flat");
  });
  it("a malformed table is logged and degrades to all-3d", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    fs.writeFileSync(path.join(dir, "_default_views.json"), "{nope");
    expect(loadDefaultViewTable(dir)).toEqual({});
    fs.writeFileSync(path.join(dir, "_default_views.json"), '{"category":{"x":"4d"}}');
    expect(loadDefaultViewTable(dir)).toEqual({});
    expect(err).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });
});

describe("taskPromptJudged", () => {
  it("is null without the key, [] for an explicit empty list, and the normalized list otherwise", () => {
    const parse = (extra: string) => parseTaskFile(`id: x\n${extra}---\nb`)!;
    expect(taskPromptJudged(parse(""))).toBeNull();
    expect(taskPromptJudged(parse("prompt_breaking: []\n"))).toEqual([]);
    expect(taskPromptJudged(parse("prompt_breaking: [v3, v2, nope]\n"))).toEqual(["v2", "v3"]);
    expect(taskPromptBreaking(parse(""))).toEqual([]);
  });
});

describe("animate variants (fixture fs)", () => {
  const TEMPLATE = "kind: animate\ntemplate_version: v2\ncategory: animation\ncapture: video\n---\nAnimate \"{base_title}\".\n\n{hint_line}\n";
  const make = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-variants-"));
    fs.mkdirSync(path.join(root, "_variants"));
    fs.writeFileSync(path.join(root, "_variants", "animate.md"), TEMPLATE);
    const task = (id: string, extra: string[] = []) => fs.writeFileSync(path.join(root, id + ".md"), ["id: " + id, "title: T " + id, "category: scene", "difficulty: 2", "capture: stills", ...extra, "---", "Body."].join("\n"));
    task("chest", ["animate_hint: the lid opens"]);
    task("old-one", ["status: archived"]);
    task("calib", ["status: calibration"]);
    task("spinner", ["capture: video"]);
    return { root, task };
  };

  it("lists variants only on request, for the tasks that have one", () => {
    const { root } = make();
    try {
      expect(listTasks(root).map((t) => t.id).sort()).toEqual(["calib", "chest", "old-one", "spinner"]);
      expect(listTasks(root, { variants: true }).map((t) => t.id).sort()).toEqual(["calib", "chest", "chest~animate", "old-one", "old-one~animate", "spinner"]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("lists none when the template is missing", () => {
    const { root } = make();
    try {
      fs.rmSync(path.join(root, "_variants"), { recursive: true, force: true });
      expect(listTasks(root, { variants: true }).some((t) => t.variant)).toBe(false);
      expect(getTask("chest~animate", root)).toBeNull();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("getTask resolves a variant id and refuses unavailable or malformed ones", () => {
    const { root } = make();
    try {
      const v = getTask("chest~animate", root)!;
      expect(v.prompt).toBe('Animate "T chest".\n\nWhat should move: the lid opens');
      expect(v.baseTask).toBe("chest");
      expect(taskDeliverable(v)).toBe("video");
      for (const bad of ["calib~animate", "spinner~animate", "nope~animate", "chest~animate~animate", "chest~wiggle"]) expect(getTask(bad, root)).toBeNull();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("an archived base makes its variant unpairable and animated-flagged", () => {
    const { root } = make();
    try {
      expect(unpairableTaskIds(root)).toEqual(new Set(["calib", "old-one", "old-one~animate"]));
      expect(animatedTaskIds(root)).toEqual(new Set(["spinner", "chest~animate", "old-one~animate"]));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("archives and lists the composed prompt under the variant id", () => {
    const { root } = make();
    try {
      const v = getTask("chest~animate", root)!;
      archiveTaskPromptVersion(v, root);
      expect(fs.existsSync(path.join(root, "_versions", "chest~animate", "v1.md"))).toBe(true);
      expect(listTaskPromptVersions("chest~animate", root)).toEqual([{ version: "v1", prompt: v.prompt, latest: true }]);
      expect(() => archiveTaskPromptVersion(v, root)).not.toThrow();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
