// User intent: pin the web side of the animate-variant model (ids, who gets a variant, composition) so it cannot drift from
// harness/blenderbench/task_variants.py; the parity test below reads the real tasks/ directory against a harness-made fixture.
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  animateSettings, baseTaskId, hasVariant, isTaskOrVariantId, isVariantId, makeVariant, parseVariantId, parseVariantTemplate,
  variantId, variantUnavailableReason, nestVariants, taskIdLabel, nestVariantTasks, splitHintLine, HINT_LINE_PREFIX, taskTitleFor,
} from "./taskVariants";
import { listTasks, tasksDir } from "./tasksData";
import { taskPromptBreaking, taskPromptVersion } from "./tasksData";
import { isAnimatedTask } from "./taskKinds";
import parity from "./__fixtures__/variantParity.json";
import type { BenchTask } from "./promptCompose";

const TEMPLATE = `kind: animate
template_version: v3
category: animation
skill: animation
animation: {frames: 120, fps: 24}
capture: video
budget: {tool_calls: 200}
modes: [full]
---
Open scene from "{base_title}".

{hint_line}

Runs frame 1 to {frames} at {fps} fps.
`;

const base = (extra: Partial<BenchTask> = {}, headers: Record<string, string> = {}): BenchTask => ({
  id: "chest", title: "Stylized chest", category: "modeling", difficulty: 3, capture: "stills", prompt: "Build a chest.",
  extraHeaders: { prompt_version: "v4", ...headers }, ...extra,
});
const template = parseVariantTemplate(TEMPLATE);

describe("variant ids", () => {
  it("round-trips and parses", () => {
    expect(variantId("brig-at-sunrise")).toBe("brig-at-sunrise~animate");
    expect(parseVariantId("brig-at-sunrise~animate")).toEqual({ base: "brig-at-sunrise", kind: "animate" });
    expect(baseTaskId("chest~animate")).toBe("chest");
    expect(baseTaskId("chest")).toBe("chest");
  });
  it.each(["a~animate~animate", "chest~wiggle", "Chest~animate", "chest", "~animate", "chest~", "c~animate", "../x~animate"])("rejects %s", (bad) => {
    expect(parseVariantId(bad)).toBeNull();
    expect(isVariantId(bad)).toBe(false);
  });
  it("rejects an unknown kind or bad base when building", () => {
    expect(() => variantId("chest", "wiggle" as never)).toThrow();
    expect(() => variantId("chest~animate")).toThrow();
  });
  it("accepts a plain slug or a variant id as a task id, nothing else", () => {
    expect(isTaskOrVariantId("chest")).toBe(true);
    expect(isTaskOrVariantId("chest~animate")).toBe(true);
    expect(isTaskOrVariantId("chest~wiggle")).toBe(false);
    expect(isTaskOrVariantId("../chest")).toBe(false);
    expect(isTaskOrVariantId("")).toBe(false);
  });
});

describe("template", () => {
  it("parses frontmatter and body", () => {
    expect(template).toMatchObject({ kind: "animate", version: "v3", category: "animation", skill: "animation", capture: "video", modes: ["full"], frames: 120, fps: 24, budgetToolCalls: 200 });
    expect(template.body.startsWith("Open scene")).toBe(true);
  });
  it("rejects a file without the separator or of another kind", () => {
    expect(() => parseVariantTemplate("kind: animate\nno separator")).toThrow(/separator/);
    expect(() => parseVariantTemplate(TEMPLATE.replace("kind: animate", "kind: wiggle"))).toThrow(/kind/);
  });
});

describe("who gets a variant", () => {
  it("a plain active or archived task does", () => {
    expect(hasVariant(base())).toBe(true);
    expect(hasVariant(base({ status: "archived" }))).toBe(true);
  });
  it.each([
    ["calibration", base({ status: "calibration" })],
    ["already video", base({ capture: "video" })],
    ["has an animation block", base({}, { animation: "{frames: 72, fps: 24}" })],
    ["opted out", base({}, { animate: "false" })],
    ["is a variant", base({ id: "chest~animate" })],
  ])("%s does not", (_name, task) => {
    expect(hasVariant(task)).toBe(false);
    expect(variantUnavailableReason(task)).toBeTruthy();
  });
  it("animate: true keeps it on", () => {
    expect(hasVariant(base({}, { animate: "true" }))).toBe(true);
  });
});

describe("makeVariant", () => {
  it("builds the chained video task from the base and the template", () => {
    const v = makeVariant(base({}, { animate_hint: "the lid opens" }), template);
    expect(v).toMatchObject({ id: "chest~animate", title: "Stylized chest · animated", category: "animation", skill: "animation", difficulty: 3, capture: "video", variant: "animate", baseTask: "chest", variantTemplateVersion: "v3" });
    expect(v.extraHeaders).toMatchObject({ depends_on: "chest", prompt_version: "v1", animate_hint: "the lid opens" });
    expect(v.prompt).toBe('Open scene from "Stylized chest".\n\nWhat should move: the lid opens\n\nRuns frame 1 to 120 at 24 fps.');
    expect(isAnimatedTask(v)).toBe(true);
  });
  it("leaves no blank gap without a hint and honours the frame override", () => {
    const v = makeVariant(base({}, { animate_frames: "168" }), template);
    expect(v.prompt).toBe('Open scene from "Stylized chest".\n\nRuns frame 1 to 168 at 24 fps.');
    expect(v.extraHeaders?.animation).toBe("{frames: 168, fps: 24}");
  });
  it("carries its own version and breaking list, not the base's", () => {
    const v = makeVariant(base({}, { animate_prompt_version: "v3", animate_prompt_breaking: "[v2]", prompt_breaking: "[v4]" }), template);
    expect(taskPromptVersion(v)).toBe("v3");
    expect(taskPromptBreaking(v)).toEqual(["v2"]);
    expect(taskPromptVersion(makeVariant(base(), template))).toBe("v1");
  });
  it("an archived base gives an archived variant; refuses unavailable bases", () => {
    expect(makeVariant(base({ status: "archived" }), template).status).toBe("archived");
    expect(() => makeVariant(base({ capture: "video" }), template)).toThrow(/already animated/);
  });
  it("reads quoted and commented header values like the harness", () => {
    expect(animateSettings({ extraHeaders: { animate_hint: '"it spins"  # note' } }).hint).toBe("it spins");
    expect(animateSettings({ extraHeaders: { animate_hint: "it spins  # note" } }).hint).toBe("it spins");
    expect(animateSettings({ extraHeaders: { animate_frames: "abc" } }).frames).toBeNull();
  });
});

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

describe("parity with the harness (variantParity.json, made by harness list_tasks(include_variants=True))", () => {
  it("lists the same variants, with the same composed brief, as the harness", () => {
    const root = fileURLToPath(new URL("../../../tasks", import.meta.url));
    const mine = listTasks(root, { variants: true }).filter((t) => t.variant).map((t) => ({
      id: t.id, title: t.title, status: t.status ?? "active", base_task: t.baseTask, depends_on: t.extraHeaders?.depends_on,
      prompt_version: taskPromptVersion(t), prompt_breaking: taskPromptBreaking(t), template_version: t.variantTemplateVersion,
      hint: t.extraHeaders?.animate_hint ?? null, category: t.category, capture: t.capture, difficulty: t.difficulty, prompt_sha256: sha(t.prompt),
    })).sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(mine).toEqual(parity);
  });
  it("tasksDir() resolves to the same directory from apps/web", () => {
    expect(tasksDir().replace(/\\/g, "/")).toMatch(/tasks$/);
  });
});

describe("listing helpers", () => {
  it("nests each variant straight after its base, even with similar ids between them", () => {
    expect(nestVariants(["cube", "arm~animate", "arm-2", "arm", "cube~animate", "zeta~animate"])).toEqual(["arm", "arm~animate", "arm-2", "cube", "cube~animate", "zeta~animate"]);
  });
  it("labels a variant by its base and 'animated', any other id as is", () => {
    expect(taskIdLabel("arm~animate")).toBe("arm · animated");
    expect(taskIdLabel("arm")).toBe("arm");
  });
});

describe("task page helpers", () => {
  it("nestVariantTasks keeps the given order, puts each variant under its base and marks it nested", () => {
    const t = (id: string) => ({ id });
    const out = nestVariantTasks([t("bb"), t("aa~animate"), t("aa"), t("cc~animate"), t("dd")]);
    expect(out.map((r) => r.task.id + (r.nested ? "*" : ""))).toEqual(["bb", "aa", "aa~animate*", "cc~animate", "dd"]);
  });
  it("splitHintLine splits the brief around the hint line, or says there is none", () => {
    const prompt = `Intro.\n\n${HINT_LINE_PREFIX}the sails fill\n\nKeep the scene.`;
    expect(splitHintLine(prompt, "the sails fill")).toEqual({ before: "Intro.", line: "What should move: the sails fill", after: "Keep the scene." });
    expect(splitHintLine(prompt, null)).toBeNull();
    expect(splitHintLine(prompt, "something else")).toBeNull();
  });
});

describe("taskTitleFor", () => {
  const titles = new Map([["arm", "Robotic arm"], ["arm~animate", "Robotic arm · animated"], ["cube", "Cube"]]);
  it("uses the listed title, else derives a variant title from its base, else null", () => {
    expect(taskTitleFor("arm", titles)).toBe("Robotic arm");
    expect(taskTitleFor("arm~animate", titles)).toBe("Robotic arm · animated");
    expect(taskTitleFor("cube~animate", titles)).toBe("Cube · animated");
    expect(taskTitleFor("gone", titles)).toBeNull();
    expect(taskTitleFor("gone~animate", titles)).toBeNull();
    expect(taskTitleFor(null, titles)).toBeNull();
  });
});
