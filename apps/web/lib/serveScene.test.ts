import { describe, expect, it, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serveScene } from "./serveScene";
import { sceneKeysFor } from "./sceneVariants";
import { sceneLoadPlan, withSceneKeys } from "./sceneLoadPlan";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scene-"));
  fs.writeFileSync(path.join(dir, "scene.glb"), "RAW");
  fs.writeFileSync(path.join(dir, "scene.proxy.glb"), "PX");
  fs.writeFileSync(path.join(dir, "scene.web.glb"), "WEB1");
  fs.writeFileSync(
    path.join(dir, "glb_optimize.json"),
    JSON.stringify({
      outputs: {
        "scene.proxy.glb": { source: "scene.glb", source_sha256: "a", source_bytes: 3, bytes: 2 },
        "scene.web.glb": { source: "scene.glb", source_sha256: "b", source_bytes: 3, bytes: 4 },
        "scene.preview.web.glb": { source: "scene.preview.glb", source_sha256: "c", source_bytes: 1, bytes: 9 }, // file missing
      },
    }),
  );
});

const get = (qs: string) => serveScene(new Request(`http://x/api/scene/r${qs}`), dir);

describe("serveScene", () => {
  it("only vouches for companions present at the manifest size", () => {
    const k = sceneKeysFor(dir);
    expect(k.proxy && k.web).toBeTruthy();
    expect(k.webPreview).toBeUndefined();
  });
  it("a proxy built from the legacy bake is not offered to the RAW view (RAW must be raw)", () => {
    const legacy = fs.mkdtempSync(path.join(os.tmpdir(), "scene-legacy-"));
    fs.writeFileSync(path.join(legacy, "scene.glb"), "RAW");
    fs.writeFileSync(path.join(legacy, "scene.preview.glb"), "B");
    fs.writeFileSync(path.join(legacy, "scene.proxy.glb"), "PX");
    fs.writeFileSync(path.join(legacy, "glb_optimize.json"), JSON.stringify({
      outputs: { "scene.proxy.glb": { source: "scene.preview.glb", source_sha256: "p", source_bytes: 1, bytes: 2 } },
    }));
    const k = sceneKeysFor(legacy);
    expect(k.proxy).toBeUndefined();
    expect(k.proxyPreview).toBeTruthy();
    expect(withSceneKeys("/s", "raw", k)).toBe("/s");
    expect(withSceneKeys("/s", "preview", k)).toBe(`/s?x=${k.proxyPreview}`);
    expect(serveScene(new Request("http://x/api/scene/r?variant=proxy"), legacy).status).toBe(404);
    expect(serveScene(new Request("http://x/api/scene/r?source=preview&variant=proxy"), legacy).status).toBe(200);
  });
  it("serves raw by default with the short cache", async () => {
    const r = get("");
    expect(await r.text()).toBe("RAW");
    expect(r.headers.get("cache-control")).toContain("max-age=60");
  });
  it("immutable-caches a variant only when v matches the current key", async () => {
    const k = sceneKeysFor(dir);
    const hit = get(`?variant=proxy&v=${k.proxy}`);
    expect(await hit.text()).toBe("PX");
    expect(hit.headers.get("cache-control")).toContain("immutable");
    expect(get("?variant=proxy&v=0000000000000000").headers.get("cache-control")).not.toContain("immutable");
  });
  it("404s a missing companion so the viewer falls back", () => {
    expect(get("?source=preview&variant=web").status).toBe(404);
  });
  it("never leaks a path or file name in headers", () => {
    const k = sceneKeysFor(dir);
    const r = get(`?variant=web&v=${k.web}`);
    expect(JSON.stringify([...r.headers])).not.toMatch(/scene\.|\.glb|tmp/i);
  });
  it("plan built from advertised keys round-trips to servable urls", async () => {
    const url = withSceneKeys("/api/scene/r", "raw", sceneKeysFor(dir));
    const steps = sceneLoadPlan(url);
    expect(steps.map((s) => s.kind)).toEqual(["proxy", "web", "raw"]);
    const r = serveScene(new Request("http://x" + steps[1].url), dir);
    expect(await r.text()).toBe("WEB1");
  });
  it("blind responses: no validators, short private caching, no immutable, even with a matching v", async () => {
    const k = sceneKeysFor(dir);
    for (const qs of ["", `?variant=web&v=${k.web}`, "?variant=proxy"]) {
      const r = serveScene(new Request(`http://x/api/vote-scene/t${qs}`), dir, { blind: true });
      expect(r.status).toBe(200);
      expect(r.headers.get("etag")).toBeNull();
      expect(r.headers.get("last-modified")).toBeNull();
      expect(r.headers.get("cache-control")).toBe("private, max-age=600");
    }
    const cond = serveScene(new Request("http://x/v?variant=proxy", { headers: { "if-none-match": "*" } }), dir, { blind: true });
    expect(cond.status).toBe(200);
  });
  it("drops a companion whose source GLB changed size after it was built", () => {
    fs.writeFileSync(path.join(dir, "scene.glb"), "RAW-CHANGED");
    const k = sceneKeysFor(dir);
    expect(k.web).toBeUndefined();
    expect(k.proxy).toBeUndefined();
    expect(get("?variant=web").status).toBe(404);
    fs.writeFileSync(path.join(dir, "scene.glb"), "RAW");
    expect(sceneKeysFor(dir).web).toBeTruthy();
  });
  it("folds the build tool version into the key, so a tool bump changes the URL", () => {
    const mpath = path.join(dir, "glb_optimize.json");
    const m = JSON.parse(fs.readFileSync(mpath, "utf8"));
    const before = sceneKeysFor(dir).web;
    fs.writeFileSync(mpath, JSON.stringify({ ...m, tool: "glb-optimize/2" }));
    const after = sceneKeysFor(dir).web;
    fs.writeFileSync(mpath, JSON.stringify(m));
    expect(before && after && before !== after).toBe(true);
  });
});
