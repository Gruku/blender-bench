import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { fileURLToPath } from "node:url";
import { GET } from "./route";

const FIXTURE = fileURLToPath(new URL("../../../../lib/__fixtures__/runs", import.meta.url));
const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const NO_GLB = "demo-scene__openai-gpt-5.6-luna__raw__r1__20260101-000100";

const prevEnv = process.env.BENCH_RUNS_DIR;
beforeAll(() => {
  process.env.BENCH_RUNS_DIR = FIXTURE;
});
afterAll(() => {
  if (prevEnv === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prevEnv;
});

function call(run: string, source = "") {
  return GET(new Request(`http://x${source}`), { params: Promise.resolve({ run }) });
}

describe("scene route", () => {
  it("serves scene.glb with the gltf-binary content-type", async () => {
    const res = await call(RUN);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("model/gltf-binary");
  });

  it("serves the separate baked preview without replacing the raw artifact", async () => {
    const raw = await (await call(RUN)).text();
    const preview = await (await call(RUN, "?source=preview")).text();
    expect(preview).toContain("preview fixture");
    expect(preview).not.toBe(raw);
  });

  it("404s a malformed run id and a run without a glb", async () => {
    expect((await call("not-a-run")).status).toBe(404);
    expect((await call(NO_GLB)).status).toBe(404);
  });
});
