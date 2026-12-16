// User intent: prove the screenshots route serves a run's sidecar images and
// refuses everything else, so the transcript inspector's image_ref links resolve
// without opening a path-traversal hole.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { fileURLToPath } from "node:url";
import { GET } from "./route";

const FIXTURE = fileURLToPath(new URL("../../../../../lib/__fixtures__/runs", import.meta.url));
const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";

const prevEnv = process.env.BENCH_RUNS_DIR;
beforeAll(() => {
  process.env.BENCH_RUNS_DIR = FIXTURE;
});
afterAll(() => {
  if (prevEnv === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prevEnv;
});

function call(run: string, file: string) {
  return GET(new Request("http://x"), { params: Promise.resolve({ run, file }) });
}

describe("screenshots route", () => {
  it("serves an existing sidecar screenshot with an image content-type", async () => {
    const res = await call(RUN, "shot-abcdef.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });

  it("404s a bad run id", async () => {
    expect((await call("not-a-run", "shot-abcdef.png")).status).toBe(404);
  });

  it("404s a non-image / traversal filename", async () => {
    expect((await call(RUN, "..")).status).toBe(404);
    expect((await call(RUN, "../transcript.jsonl")).status).toBe(404);
    expect((await call(RUN, "metrics.json")).status).toBe(404);
    expect((await call(RUN, "missing.png")).status).toBe(404);
  });
});
