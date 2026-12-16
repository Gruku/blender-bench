// User intent: prove the real publish staging step (deploy/lib/stage_splat.sh, used by publish-runs.sh) ships the
// splat viewer's contract files and can never ship model.ply or a training dataset, whatever sits in the run dir.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SPLAT_PUBLISH_PATHS } from "./splatContract";

const STAGE_SH = path.resolve(__dirname, "../../../deploy/lib/stage_splat.sh").replace(/\\/g, "/");
const PUBLISH_RUNS = path.resolve(__dirname, "../../../deploy/publish-runs.sh");
const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;

let tmp = "";
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-stage-splat-")).replace(/\\/g, "/");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function put(root: string, rel: string, body = "x") {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}
function listFiles(dir: string, rel = ""): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(path.join(dir, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`],
  );
}
function stage(src: string, dst: string) {
  const r = spawnSync("bash", ["-c", `source '${STAGE_SH}' && stage_splat '${src}' '${dst}'`], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return listFiles(path.join(dst, "splat")).sort();
}
function fullRun(root: string) {
  for (const rel of [
    "splat/lod/lod-meta.json", "splat/lod/0_0/meta.json", "splat/lod/0_0/means_l.webp", "splat/lod/1_0/meta.json",
    "splat/views.json", "splat/status.json", "splat/sky_equirect.png",
    // never published:
    "splat/model.ply", "splat/model.sog", "splat/train.json", "splat/dataset/images/view_0000.png",
    "splat/dataset/sparse/0/points3D.txt", "splat/lod/stray.ply", "splat/lod/0_0/leftover.ply", "splat/lod/notes.txt",
  ]) put(root, rel);
}

describe.skipIf(!hasBash)("stage_splat.sh", () => {
  it("copies exactly the contract files and drops model.ply, datasets and stray lod files", () => {
    const src = `${tmp}/run`;
    fullRun(src);
    const got = stage(src, `${tmp}/stage`);
    expect(got).toEqual([
      "lod/0_0/means_l.webp", "lod/0_0/meta.json", "lod/1_0/meta.json", "lod/lod-meta.json",
      "sky_equirect.png", "status.json", "views.json",
    ]);
    expect(got.some((f) => /model\.|dataset|\.ply|train\.json/.test(f))).toBe(false);
  });

  it("publishes no splat dir at all when the LOD entry is missing (half-built or failed run)", () => {
    const src = `${tmp}/run`;
    put(src, "splat/views.json");
    put(src, "splat/status.json");
    put(src, "splat/model.ply");
    expect(stage(src, `${tmp}/stage`)).toEqual([]);
    expect(fs.existsSync(`${tmp}/stage/splat`)).toBe(false);
  });

  it("is a no-op for runs that never had splat", () => {
    fs.mkdirSync(`${tmp}/run`, { recursive: true });
    expect(stage(`${tmp}/run`, `${tmp}/stage`)).toEqual([]);
  });
});

describe("publish-runs.sh wiring", () => {
  it("stages splat through the shared allowlist step (and never copies splat/ wholesale)", () => {
    const text = fs.readFileSync(PUBLISH_RUNS, "utf8");
    expect(text).toMatch(/source "\$HERE\/lib\/stage_splat\.sh"/);
    expect(text).toMatch(/stage_splat "\$\{d%\/\}" "\$stage\/\$id"/);
    expect(text).not.toMatch(/cp -r "\$\{d\}splat/);
  });
  it("the allowlist names exactly the contract", () => {
    const entries = fs
      .readFileSync(path.resolve(__dirname, "../../../deploy/splat-publish-allowlist.txt"), "utf8")
      .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    expect(entries.sort()).toEqual([...SPLAT_PUBLISH_PATHS].sort());
  });
});
