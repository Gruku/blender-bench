import "server-only";
import fs from "node:fs";
import path from "node:path";
import { composePrompt } from "./promptCompose";
import { RUN_MODES, type RunMode } from "./modes";
import {
  getCategorySystemPrompt,
  getSystemPrompt,
  listBlocks,
  listTasks,
  taskPromptVersion,
  taskPromptJudged,
  tasksDir,
} from "./tasksData";
import type { CurrentVersions, TaskVersions } from "./runDrift";

/**
 * User intent: know what the LATEST version of every prompt is, so a run's
 * recorded versions can be compared against it and drift made visible.
 *
 * This is the fs-reading half of the drift feature; `runDrift.ts` stays pure and
 * does the comparing. The repo's declared-version fields (system.md `version:`,
 * task `prompt_version:`, block `version:`, HARNESS_PROMPT_VERSION) are the
 * source of truth — this module only gathers them.
 */

/**
 * Matches a top-level `HARNESS_PROMPT_VERSION = "..."` assignment. Anchored to
 * column 0 so an indented lookalike (inside a class or function) cannot match.
 */
const HARNESS_VERSION_RE = /^HARNESS_PROMPT_VERSION\s*=\s*["']([^"']+)["']/m;

/** The runner module that owns each mode's harness prompt (harness/modes.py). */
const MODE_RUNNER_FILE: Record<RunMode, string> = {
  full: "raw.py",
  "3d": "raw3d.py",
  oneshot: "oneshot.py",
};

/**
 * Resolve the harness runners dir: env override, else repo-root `harness/`.
 *
 * REQUIRES A REPO CHECKOUT. The production image is a Next standalone build
 * (apps/web/Dockerfile) that does not contain `harness/`, and deploy/docker-
 * compose.yml sets no BENCH_HARNESS_RUNNERS_DIR — so there this resolves to a
 * nonexistent path and every harness lookup yields null → the harness axis
 * reports `unknown` and no run can read green.
 *
 * That is currently unreachable rather than broken: drift is surfaced only in
 * the Eval Lab, which is gated on BENCH_DEV, and compose leaves BENCH_DEV unset
 * on purpose. If drift is ever surfaced on a non-dev page, mounting the runners
 * and setting BENCH_HARNESS_RUNNERS_DIR becomes a hard prerequisite.
 */
export function harnessRunnersDir(): string {
  return (
    process.env.BENCH_HARNESS_RUNNERS_DIR ||
    path.resolve(process.cwd(), "..", "..", "harness", "blenderbench", "runners")
  );
}

/** Extract the declared harness prompt version from runner source, or null. */
export function parseHarnessPromptVersion(source: string): string | null {
  return HARNESS_VERSION_RE.exec(source)?.[1] ?? null;
}

/**
 * Latest harness prompt version per mode, scraped from the Python runners.
 *
 * These versions live as Python constants and the web layer is TypeScript, so a
 * scrape is the only available link — there is no importable API. The trade-off
 * is accepted deliberately: `currentVersions.test.ts` asserts all three still
 * resolve against the real harness source, so a REFACTOR that renames or
 * reshapes the constants fails loudly in CI instead of silently marking every
 * run "unknown". A generated manifest was rejected because it can drift from
 * the constants it mirrors without anything noticing.
 *
 * That guard's reach ends at CI. It cannot catch a PACKAGING gap — an
 * environment where `harness/` simply isn't on disk still degrades silently to
 * all-null here. See `harnessRunnersDir()` for why that is currently
 * unreachable, and what would make it reachable.
 */
export function harnessPromptVersions(dir: string = harnessRunnersDir()): Record<RunMode, string | null> {
  const versions = {} as Record<RunMode, string | null>;
  for (const mode of RUN_MODES) {
    try {
      versions[mode] = parseHarnessPromptVersion(
        fs.readFileSync(path.join(dir, MODE_RUNNER_FILE[mode]), "utf8"),
      );
    } catch {
      // An unreadable runner is reported as unknown, never as current.
      versions[mode] = null;
    }
  }
  return versions;
}

export type LoadCurrentVersionsOptions = {
  tasksRoot?: string;
  runnersDir?: string;
};

/** Gather the latest declared version of every prompt that feeds a run. */
export function loadCurrentVersions(options: LoadCurrentVersionsOptions = {}): CurrentVersions {
  const root = options.tasksRoot ?? tasksDir();
  const blocks = listBlocks(root);
  const categories = new Map<string, { id: string; version: string } | null>();

  const tasks: Record<string, TaskVersions> = {};
  for (const task of listTasks(root, { variants: true })) {
    // composePrompt owns the rule for which blocks apply (scope "all" plus the
    // task's own refs); reuse it so drift can never disagree with the prompt the
    // harness would actually compose.
    const applied: Record<string, string> = {};
    for (const segment of composePrompt(task, blocks).segments) {
      if (segment.kind === "block") applied[segment.id] = segment.version;
    }

    if (!categories.has(task.category)) {
      const prompt = task.category ? getCategorySystemPrompt(task.category, root) : null;
      categories.set(task.category, prompt ? { id: prompt.id, version: prompt.version } : null);
    }

    tasks[task.id] = {
      promptVersion: taskPromptVersion(task),
      ...(taskPromptJudged(task) ? { breaking: taskPromptJudged(task)! } : {}),
      category: categories.get(task.category) ?? null,
      blocks: applied,
    };
  }

  return {
    system: getSystemPrompt(root)?.version ?? null,
    harness: harnessPromptVersions(options.runnersDir ?? harnessRunnersDir()),
    tasks,
  };
}
