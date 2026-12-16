// User intent: pin which splat files may be served, synced and published, and prove model.ply and the
// training datasets can never pass any of the three gates.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSplatPublishPath, isSplatSyncPath, isSyncablePath, SPLAT_PUBLISH_PATHS, SPLAT_SYNC_PATHS, splatServedType,
} from "./splatContract";

const OK_LOD = ["lod/lod-meta.json", "lod/0_0/meta.json", "lod/0_0/means_l.webp", "lod/12_3/sh0.webp"];
const NEVER = [
  "model.ply", "model.sog", "lod/model.ply", "lod/0_0/model.ply", "dataset/images/view_0000.png",
  "dataset/sparse/0/points3D.txt", "images/view_0000.png", "sparse/0/cameras.txt", "lod/stray.ply", "lod/", "lod",
  "lod/../model.ply", "lod/0_0/../../model.ply", "../model.ply", "/etc/passwd", "lod//x.json", "lod/.hidden.json",
  "lod/a/b/c.json", "views.json.bak", "Views.json", "sky_equirect.png.tmp",
];

describe("splatServedType", () => {
  it("serves the lod tree, views.json and the sky with the right content types", () => {
    expect(splatServedType("lod/lod-meta.json")).toBe("application/json");
    expect(splatServedType("lod/0_0/means_l.webp")).toBe("image/webp");
    expect(splatServedType("views.json")).toBe("application/json");
    expect(splatServedType("sky_equirect.png")).toBe("image/png");
  });
  it("serves nothing else (status/train json, model.ply, datasets, traversal)", () => {
    for (const rel of [...NEVER, "status.json", "train.json"]) expect(splatServedType(rel), rel).toBeNull();
  });
});

describe("publish and sync allowlists", () => {
  it("publish carries lod/**, views.json, status.json, sky_equirect.png and nothing heavy", () => {
    for (const rel of [...OK_LOD, "views.json", "status.json", "sky_equirect.png"]) expect(isSplatPublishPath(rel), rel).toBe(true);
    for (const rel of [...NEVER, "train.json"]) expect(isSplatPublishPath(rel), rel).toBe(false);
  });
  it("sync additionally carries train.json for the /dev/splats tracker, still never model.ply", () => {
    expect(isSplatSyncPath("train.json")).toBe(true);
    for (const rel of NEVER) expect(isSplatSyncPath(rel), rel).toBe(false);
  });
  it("isSyncablePath leaves non-splat paths alone and filters inside splat/", () => {
    expect(isSyncablePath("metrics.json")).toBe(true);
    expect(isSyncablePath("renders/hero.png")).toBe(true);
    expect(isSyncablePath("splat/lod/lod-meta.json")).toBe(true);
    expect(isSyncablePath("splat/model.ply")).toBe(false);
    expect(isSyncablePath("splat/dataset/images/view_0000.png")).toBe(false);
    expect(isSyncablePath("splat/")).toBe(false);
    expect(isSyncablePath("splat")).toBe(false);
    expect(isSyncablePath("splatter/model.ply")).toBe(true); // a different top-level name is not splat/
    expect(isSyncablePath("splat4d/model/fg.ftgs.safetensors")).toBe(false); // the raw 4D model stays on the runner
    expect(isSyncablePath("splat4d/fg.sog")).toBe(true);
    expect(isSyncablePath(".resume-attempt/state.json")).toBe(false);
  });
});

describe("deploy/splat-publish-allowlist.txt", () => {
  const file = path.resolve(__dirname, "../../../deploy/splat-publish-allowlist.txt");
  const entries = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  it("lists exactly the contract's publish paths", () => {
    expect([...entries].sort()).toEqual([...SPLAT_PUBLISH_PATHS].sort());
  });
  it("sync is publish plus train.json only", () => {
    expect([...SPLAT_SYNC_PATHS].filter((p) => !(SPLAT_PUBLISH_PATHS as readonly string[]).includes(p))).toEqual(["train.json"]);
  });
});
