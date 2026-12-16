// User intent: the blind-vote asset route must resolve an opaque token to a run
// and serve its media (with Range support) WITHOUT ever exposing the run id, and
// must reject bad tokens, disallowed filenames, and traversal — the same seal as
// the public renders route, just keyed by token instead of run id.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { fileURLToPath } from "node:url";
import { GET } from "./route";
import { mintToken } from "@/lib/voteTokens";

const FIXTURE = fileURLToPath(new URL("../../../../../lib/__fixtures__/runs", import.meta.url));
const ANIM_RUN = "spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000300";

const prevEnv = process.env.BENCH_RUNS_DIR;
beforeAll(() => {
  process.env.BENCH_RUNS_DIR = FIXTURE;
});
afterAll(() => {
  if (prevEnv === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prevEnv;
});

function call(token: string, file: string, range?: string) {
  const headers: Record<string, string> = {};
  if (range) headers.Range = range;
  return GET(new Request("http://x", { headers }), { params: Promise.resolve({ token, file }) });
}

describe("vote-asset route", () => {
  it("serves a token-resolved media file as 200 with Accept-Ranges", async () => {
    const token = mintToken(ANIM_RUN);
    const res = await call(token, "animation.webm");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/webm");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
  });

  it("serves a byte range as 206 (WebM seeking) with a correct Content-Range", async () => {
    const token = mintToken(ANIM_RUN);
    const res = await call(token, "animation.webm", "bytes=0-9");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toMatch(/^bytes 0-9\/\d+$/);
    expect(res.headers.get("Content-Length")).toBe("10");
  });

  it("416s an unsatisfiable range", async () => {
    const token = mintToken(ANIM_RUN);
    expect((await call(token, "animation.webm", "bytes=999999-1000000")).status).toBe(416);
  });

  it("404s an unknown token", async () => {
    expect((await call("not-a-real-token", "animation.webm")).status).toBe(404);
  });

  it("404s a disallowed / traversal filename even with a valid token", async () => {
    const token = mintToken(ANIM_RUN);
    expect((await call(token, "metrics.json")).status).toBe(404);
    expect((await call(token, "..")).status).toBe(404);
    expect((await call(token, "../metrics.json")).status).toBe(404);
  });

  it("serves an ARCHIVED run's still too (the source of an animated version may have been archived)", async () => {
    const archivedFixture = fileURLToPath(new URL("../../../../../lib/__fixtures__/runs-archive", import.meta.url));
    process.env.BENCH_RUNS_DIR = archivedFixture;
    try {
      const res = await call(mintToken("old-scene__glm-5.2__r1__20250101-000000"), "hero.png");
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/png");
    } finally {
      process.env.BENCH_RUNS_DIR = FIXTURE;
    }
  });
});
