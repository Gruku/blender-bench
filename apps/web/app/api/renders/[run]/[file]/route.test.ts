import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { fileURLToPath } from "node:url";
import { GET } from "./route";

const FIXTURE = fileURLToPath(new URL("../../../../../lib/__fixtures__/runs", import.meta.url));
const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const ANIM_RUN = "spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000300";

const prevEnv = process.env.BENCH_RUNS_DIR;
beforeAll(() => {
  process.env.BENCH_RUNS_DIR = FIXTURE;
});
afterAll(() => {
  if (prevEnv === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prevEnv;
});

function call(run: string, file: string, range?: string, query = "") {
  const headers: Record<string, string> = {};
  if (range) headers.Range = range;
  return GET(new Request(`http://x/${query}`, { headers }), { params: Promise.resolve({ run, file }) });
}

describe("render route", () => {
  it("serves an existing render with an image content-type", async () => {
    const res = await call(RUN, "hero.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });

  it("serves an animation .webm with a video content-type", async () => {
    const res = await call(ANIM_RUN, "animation.webm");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/webm");
  });

  it("advertises Accept-Ranges on the full 200 response", async () => {
    const res = await call(ANIM_RUN, "animation.webm");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
  });

  it("serves a byte range as 206 with a correct Content-Range", async () => {
    const res = await call(ANIM_RUN, "animation.webm", "bytes=0-4");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toMatch(/^bytes 0-4\/\d+$/);
    expect(res.headers.get("Content-Length")).toBe("5");
    expect((await res.arrayBuffer()).byteLength).toBe(5);
  });

  it("416s an unsatisfiable range", async () => {
    const res = await call(ANIM_RUN, "animation.webm", "bytes=999999-1000000");
    expect(res.status).toBe(416);
  });

  it("?download=1 makes the video an attachment with a readable name, bytes unchanged", async () => {
    const res = await call(ANIM_RUN, "animation.webm", undefined, "?download=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toContain('attachment; filename="spin-cube__anthropic-claude-sonnet-5__raw__r1__animation.webm"');
    expect(res.headers.get("Content-Type")).toBe("video/webm");
    const plain = await call(ANIM_RUN, "animation.webm");
    expect(plain.headers.get("Content-Disposition")).toBeNull(); // inline playback is untouched
    expect((await res.arrayBuffer()).byteLength).toBe((await plain.arrayBuffer()).byteLength);
  });

  it("?download=1 never decorates errors", async () => {
    const res = await call(ANIM_RUN, "missing.webm", undefined, "?download=1");
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Disposition")).toBeNull();
  });

  it("404s a bad run id", async () => {
    expect((await call("not-a-run", "hero.png")).status).toBe(404);
  });

  it("404s a non-image / traversal filename", async () => {
    expect((await call(RUN, "..")).status).toBe(404);
    expect((await call(RUN, "metrics.json")).status).toBe(404);
    expect((await call(RUN, "missing.png")).status).toBe(404);
  });
});

describe("render route — archived runs", () => {
  const ARCHIVE_FIXTURE = fileURLToPath(new URL("../../../../../lib/__fixtures__/runs-archive", import.meta.url));
  const ARCHIVED_RUN = "old-scene__glm-5.2__r1__20250101-000000";

  beforeAll(() => {
    process.env.BENCH_RUNS_DIR = ARCHIVE_FIXTURE;
  });
  afterAll(() => {
    process.env.BENCH_RUNS_DIR = FIXTURE;
  });

  it("serves a render for a run living under _archive", async () => {
    // Archived runs render fully on their detail page; the route resolves the
    // _archive location transparently.
    const res = await call(ARCHIVED_RUN, "hero.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });
});
