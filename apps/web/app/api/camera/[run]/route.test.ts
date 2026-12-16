// User intent: the camera route serves camera.json for real runs only and 404s otherwise.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GET } from "./route";

const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const prev = process.env.BENCH_RUNS_DIR;
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "camroute-"));
  fs.mkdirSync(path.join(dir, RUN, "renders"), { recursive: true });
  fs.writeFileSync(path.join(dir, RUN, "metrics.json"), "{}");
  fs.writeFileSync(path.join(dir, RUN, "renders", "camera.json"), '{"fov_y_deg":40}');
  process.env.BENCH_RUNS_DIR = dir;
});
afterAll(() => {
  if (prev === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
});
const call = (run: string) => GET(new Request("http://x"), { params: Promise.resolve({ run }) });

describe("camera route", () => {
  it("serves camera.json", async () => {
    const res = await call(RUN);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(await res.text()).fov_y_deg).toBe(40);
  });
  it("404s a malformed or unknown run", async () => {
    expect((await call("not-a-run")).status).toBe(404);
    expect((await call(RUN.replace("000000", "999999"))).status).toBe(404);
  });
});
