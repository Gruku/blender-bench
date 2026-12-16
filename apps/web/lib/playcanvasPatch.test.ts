// User intent: stock PlayCanvas renders Brush splat backgrounds black (hero 11 dB), so the Jacobian-clamp patch must be
// applied wherever the engine is installed (npm ci, Docker build, CI). This fails loudly when it is not, or when an
// engine bump leaves the patch behind. Re-run tools/splat-spike/viewer-bench after any bump (selection doc, Risks).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const installed = JSON.parse(fs.readFileSync(path.join(root, "node_modules/playcanvas/package.json"), "utf8")).version;

describe("playcanvas engine patch", () => {
  it("pins the exact engine version the patch was made against", () => {
    expect(pkg.dependencies.playcanvas).toBe("2.24.2");
    expect(installed).toBe("2.24.2");
    expect(fs.existsSync(path.join(root, `patches/playcanvas+${installed}.patch`))).toBe(true);
  });
  it("applies the same clamp the viewer-bench fidelity harness measured", () => {
    const bench = fs.readFileSync(path.resolve(root, "../../tools/splat-spike/viewer-bench/build.mjs"), "utf8");
    const clamp = /const jOut = "([^"]+)"/.exec(bench)?.[1];
    expect(clamp).toContain("limJ");
    expect(fs.readFileSync(path.join(root, `patches/playcanvas+${installed}.patch`), "utf8")).toContain(clamp!);
  });
  it("runs patch-package after every install", () => {
    expect(pkg.scripts.postinstall).toBe("patch-package");
  });
  it("is applied: Jacobian clamp present and the 1024 px extent cap removed in every resolvable build", () => {
    const r = spawnSync(process.execPath, [path.join(root, "scripts/check-playcanvas-patch.mjs")], { encoding: "utf8" });
    expect(r.stderr + r.stdout).toContain("PlayCanvas patch OK");
    expect(r.status).toBe(0);
  });
  it("the Dockerfile installs with the patches dir present and re-checks the result", () => {
    const docker = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
    expect(docker).toMatch(/COPY patches \.\/patches\s*\n[\s\S]*npm ci && node scripts\/check-playcanvas-patch\.mjs/);
  });
});
