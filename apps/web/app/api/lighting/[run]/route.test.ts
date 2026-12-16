import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GET } from "./route";

const FIXTURE = fileURLToPath(new URL("../../../../lib/__fixtures__/runs", import.meta.url));
const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const NO_LIGHTING = "demo-scene__openai-gpt-5.6-luna__raw__r1__20260101-000100";

const prevEnv = process.env.BENCH_RUNS_DIR;
beforeAll(() => {
  process.env.BENCH_RUNS_DIR = FIXTURE;
});
afterAll(() => {
  if (prevEnv === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prevEnv;
});

function call(run: string) {
  return GET(new Request("http://x"), { params: Promise.resolve({ run }) });
}

describe("lighting route", () => {
  it("serves lighting.json with the json content-type", async () => {
    const res = await call(RUN);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const body = JSON.parse(await res.text());
    expect(body.schema_version).toBe(1);
    expect(Array.isArray(body.lights)).toBe(true);
  });

  it("404s a malformed run id and a run without a lighting sidecar", async () => {
    expect((await call("not-a-run")).status).toBe(404);
    expect((await call(NO_LIGHTING)).status).toBe(404);
  });
});

describe("lighting route redaction", () => {
  it("redacts paths and hosts in model-authored light names on the public site, raw under BENCH_DEV", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "light-"));
    const run = "leak-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000500";
    fs.mkdirSync(path.join(dir, run));
    fs.writeFileSync(path.join(dir, run, "lighting.json"), JSON.stringify({ lights: [{ name: "C:\\Users\\bob\\hdri.exr", energy: 3 }] }));
    const prev = process.env.BENCH_RUNS_DIR;
    process.env.BENCH_RUNS_DIR = dir;
    try {
      const get = () => GET(new Request("http://x"), { params: Promise.resolve({ run }) });
      expect(await (await get()).json()).toEqual({ lights: [{ name: "<home>\\hdri.exr", energy: 3 }] });
      process.env.BENCH_DEV = "1";
      expect((await (await get()).json()).lights[0].name).toBe("C:\\Users\\bob\\hdri.exr");
    } finally {
      delete process.env.BENCH_DEV;
      process.env.BENCH_RUNS_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
