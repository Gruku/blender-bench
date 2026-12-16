import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  harnessPromptVersions,
  loadCurrentVersions,
  parseHarnessPromptVersion,
} from "./currentVersions";

const temps: string[] = [];

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

/** A minimal tasks/ tree: system prompt, one block, one task. */
function tasksFixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-versions-"));
  temps.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body, "utf8");
  }
  return root;
}

const SYSTEM = "id: blender-bench\ntitle: T\nversion: v8\n---\nbody\n";
const OPEN_BLOCK =
  "id: build-request-open\ntitle: Open\nversion: v2\nscope: all\ndefault_position: start\n---\nopen\n";
const SELECTED_BLOCK =
  "id: extra\ntitle: Extra\nversion: v5\nscope: selected\ndefault_position: end\n---\nextra\n";

describe("parseHarnessPromptVersion", () => {
  test("reads the constant out of runner source", () => {
    expect(parseHarnessPromptVersion('HARNESS_PROMPT_VERSION = "raw-v3"\n')).toBe("raw-v3");
  });

  test("tolerates single quotes and surrounding code", () => {
    const source = "SYSTEM_PROMPT = (\n  'hi'\n)\n\nHARNESS_PROMPT_VERSION = 'oneshot-v3'\n\ndef go(): ...\n";

    expect(parseHarnessPromptVersion(source)).toBe("oneshot-v3");
  });

  test("returns null when the constant is absent", () => {
    expect(parseHarnessPromptVersion("SYSTEM_PROMPT = 'hi'\n")).toBeNull();
  });

  test("ignores a lookalike that is not a top-level assignment", () => {
    expect(parseHarnessPromptVersion('    HARNESS_PROMPT_VERSION = "nested"\n')).toBeNull();
  });
});

describe("harnessPromptVersions (guards the real harness scrape)", () => {
  // This test reads the REAL runner modules on purpose. The web layer is
  // TypeScript and cannot import these Python constants, so a regex scrape is
  // the only link. If a harness refactor breaks the scrape, this must fail
  // loudly here rather than silently reporting every run as "unknown".
  test("every mode resolves to a real version from the harness source", () => {
    const versions = harnessPromptVersions();

    expect(versions.full).toMatch(/^raw-v\d+$/);
    expect(versions["3d"]).toMatch(/^raw-3d-v\d+$/);
    expect(versions.oneshot).toMatch(/^oneshot-v\d+$/);
  });

  test("a missing runners directory yields nulls rather than throwing", () => {
    const versions = harnessPromptVersions(path.join(os.tmpdir(), "no-such-runners-dir"));

    expect(versions).toEqual({ full: null, "3d": null, oneshot: null });
  });
});

describe("loadCurrentVersions", () => {
  test("reads the declared system prompt version", () => {
    const root = tasksFixture({
      "_system/system.md": SYSTEM,
      "cabin-pond.md": "id: cabin-pond\ntitle: C\ncategory: scene\ndifficulty: 3\ncapture: stills\nprompt_version: v3\n---\nbody\n",
    });

    expect(loadCurrentVersions({ tasksRoot: root }).system).toBe("v8");
  });

  test("a task's declared prompt version is exposed under its id", () => {
    const root = tasksFixture({
      "_system/system.md": SYSTEM,
      "cabin-pond.md": "id: cabin-pond\ntitle: C\ncategory: scene\ndifficulty: 3\ncapture: stills\nprompt_version: v3\n---\nbody\n",
    });

    expect(loadCurrentVersions({ tasksRoot: root }).tasks["cabin-pond"].promptVersion).toBe("v3");
  });

  test("a task with no declared prompt version is v1", () => {
    const root = tasksFixture({
      "_system/system.md": SYSTEM,
      "legacy.md": "id: legacy\ntitle: L\ncategory: scene\ndifficulty: 1\ncapture: stills\n---\nbody\n",
    });

    expect(loadCurrentVersions({ tasksRoot: root }).tasks.legacy.promptVersion).toBe("v1");
  });

  test("scope-all blocks apply to every task without being referenced", () => {
    const root = tasksFixture({
      "_system/system.md": SYSTEM,
      "_blocks/build-request-open.md": OPEN_BLOCK,
      "cabin-pond.md": "id: cabin-pond\ntitle: C\ncategory: scene\ndifficulty: 3\ncapture: stills\n---\nbody\n",
    });

    expect(loadCurrentVersions({ tasksRoot: root }).tasks["cabin-pond"].blocks).toEqual({
      "build-request-open": "v2",
    });
  });

  test("a selected block applies only to the task that references it", () => {
    const root = tasksFixture({
      "_system/system.md": SYSTEM,
      "_blocks/build-request-open.md": OPEN_BLOCK,
      "_blocks/extra.md": SELECTED_BLOCK,
      "with.md": "id: with\ntitle: W\ncategory: scene\ndifficulty: 1\ncapture: stills\nblocks: extra\n---\nbody\n",
      "without.md": "id: without\ntitle: W\ncategory: scene\ndifficulty: 1\ncapture: stills\n---\nbody\n",
    });

    const versions = loadCurrentVersions({ tasksRoot: root });

    expect(versions.tasks.with.blocks).toEqual({ "build-request-open": "v2", extra: "v5" });
    expect(versions.tasks.without.blocks).toEqual({ "build-request-open": "v2" });
  });

  test("a task whose category has an addendum exposes it", () => {
    const root = tasksFixture({
      "_system/system.md": SYSTEM,
      "_system/categories/animation.md": "id: animation\ntitle: A\nversion: v1\n---\nbody\n",
      "spin.md": "id: spin\ntitle: S\ncategory: animation\ndifficulty: 3\ncapture: video\n---\nbody\n",
    });

    expect(loadCurrentVersions({ tasksRoot: root }).tasks.spin.category).toEqual({
      id: "animation",
      version: "v1",
    });
  });

  test("a task whose category has no addendum is null, not absent", () => {
    const root = tasksFixture({
      "_system/system.md": SYSTEM,
      "_system/categories/animation.md": "id: animation\ntitle: A\nversion: v1\n---\nbody\n",
      "cabin-pond.md": "id: cabin-pond\ntitle: C\ncategory: scene\ndifficulty: 3\ncapture: stills\n---\nbody\n",
    });

    expect(loadCurrentVersions({ tasksRoot: root }).tasks["cabin-pond"].category).toBeNull();
  });

  test("a missing system prompt yields null rather than throwing", () => {
    const root = tasksFixture({
      "cabin-pond.md": "id: cabin-pond\ntitle: C\ncategory: scene\ndifficulty: 3\ncapture: stills\n---\nbody\n",
    });

    expect(loadCurrentVersions({ tasksRoot: root }).system).toBeNull();
  });

  test("harness versions are carried through per mode", () => {
    const root = tasksFixture({ "_system/system.md": SYSTEM });

    const versions = loadCurrentVersions({
      tasksRoot: root,
      runnersDir: path.join(os.tmpdir(), "no-such-runners-dir"),
    });

    expect(versions.harness).toEqual({ full: null, "3d": null, oneshot: null });
  });
});
