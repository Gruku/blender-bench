// User intent: let the orchestrator eyeball the SPLAT view on the dev server with a LOD tree that already exists
// on disk (e.g. D:/example\Blender-Bench\splat-spike\out\cabin_15k\lodpc) WITHOUT copying gigabytes: it
// builds a fake runs/ dir whose splat/lod is a directory junction to that tree. Writes nothing into the tree.
//
//   node scripts/mk-splat-devrun.mjs <lodDir> <outRunsDir> [--views <views.json>] [--sky <equirect.png>] [--lod-up z|y]
//   BENCH_RUNS_DIR=<outRunsDir> npm run dev      then open /runs/<printed id>?view=splat
//
// --views is a render_views.py views.json (Blender Z-up); its hero view becomes renders/camera.json. Bench LOD trees
// were left Z-up, so --lod-up defaults to z here (the runner's trees are Y-up: pass --lod-up y).
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name, dflt = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const [lodDir, outDir] = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
if (!lodDir || !outDir) {
  console.error("usage: node scripts/mk-splat-devrun.mjs <lodDir> <outRunsDir> [--views v.json] [--sky sky.png] [--lod-up z|y]");
  process.exit(2);
}
if (!fs.existsSync(path.join(lodDir, "lod-meta.json"))) throw new Error(`no lod-meta.json in ${lodDir}`);

const RUN_ID = "splat-dev__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const run = path.join(path.resolve(outDir), RUN_ID);
fs.mkdirSync(path.join(run, "splat"), { recursive: true });
fs.mkdirSync(path.join(run, "renders"), { recursive: true });
fs.writeFileSync(path.join(run, "metrics.json"), JSON.stringify({ status: "ok", task: "splat-dev", done_declared: true }));
const junction = path.join(run, "splat", "lod");
if (!fs.existsSync(junction)) fs.symlinkSync(path.resolve(lodDir), junction, "junction");

const lodUp = flag("--lod-up", "z");
const viewsPath = flag("--views");
if (viewsPath) {
  const views = JSON.parse(fs.readFileSync(viewsPath, "utf8"));
  const hero = views.views?.[0];
  const { scene: _scene, views: _v, ...rest } = views;
  fs.writeFileSync(path.join(run, "splat", "views.json"), JSON.stringify({ ...rest, viewer: { lod_up: lodUp } }));
  if (hero?.matrix_world) {
    // Blender Z-up world -> glTF Y-up: C = [[1,0,0],[0,0,1],[0,-1,0]] applied to the camera's position and axes.
    const m = hero.matrix_world;
    const C = [[1, 0, 0], [0, 0, 1], [0, -1, 0]];
    const R = [0, 1, 2].map((r) => [0, 1, 2].map((c) => m[r][c]));
    const mul = (A, B) => A.map((row) => [0, 1, 2].map((j) => row.reduce((s, v, k) => s + v * B[k][j], 0)));
    const Q = mul(C, R);
    const t = [m[0][3], m[1][3], m[2][3]];
    const pos = C.map((row) => row.reduce((s, v, k) => s + v * t[k], 0));
    const tr = Q[0][0] + Q[1][1] + Q[2][2];
    let q;
    if (tr > 0) {
      const s = Math.sqrt(tr + 1) * 2;
      q = [(Q[2][1] - Q[1][2]) / s, (Q[0][2] - Q[2][0]) / s, (Q[1][0] - Q[0][1]) / s, s / 4];
    } else if (Q[0][0] > Q[1][1] && Q[0][0] > Q[2][2]) {
      const s = Math.sqrt(1 + Q[0][0] - Q[1][1] - Q[2][2]) * 2;
      q = [s / 4, (Q[0][1] + Q[1][0]) / s, (Q[0][2] + Q[2][0]) / s, (Q[2][1] - Q[1][2]) / s];
    } else if (Q[1][1] > Q[2][2]) {
      const s = Math.sqrt(1 + Q[1][1] - Q[0][0] - Q[2][2]) * 2;
      q = [(Q[0][1] + Q[1][0]) / s, s / 4, (Q[1][2] + Q[2][1]) / s, (Q[0][2] - Q[2][0]) / s];
    } else {
      const s = Math.sqrt(1 + Q[2][2] - Q[0][0] - Q[1][1]) * 2;
      q = [(Q[0][2] + Q[2][0]) / s, (Q[1][2] + Q[2][1]) / s, s / 4, (Q[1][0] - Q[0][1]) / s];
    }
    fs.writeFileSync(
      path.join(run, "renders", "camera.json"),
      JSON.stringify({
        source: "model", position: pos, quaternion: q, fov_y_deg: hero.hfov_deg, aspect: 1,
        clip_start: 0.1, clip_end: 1000, shift_x: hero.shift?.[0] ?? 0, shift_y: hero.shift?.[1] ?? 0, sensor_fit: "HORIZONTAL",
      }),
    );
  }
}
const sky = flag("--sky");
if (sky) fs.copyFileSync(sky, path.join(run, "splat", "sky_equirect.png"));
console.log(`run id: ${RUN_ID}\nstart: BENCH_RUNS_DIR=${path.resolve(outDir)} npm run dev   then /runs/${RUN_ID}?view=splat`);
