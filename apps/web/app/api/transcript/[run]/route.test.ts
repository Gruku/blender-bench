import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GET } from "./route";

const FIXTURE = fileURLToPath(new URL("../../../../lib/__fixtures__/runs", import.meta.url));
const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const NO_TRANSCRIPT = "demo-scene__openai-gpt-5.6-luna__raw__r1__20260101-000100";
const WITHHELD = "spin-cube__anthropic-claude-sonnet-5__raw__r1__20260101-000300";

const prevEnv = process.env.BENCH_RUNS_DIR;
beforeAll(() => { process.env.BENCH_RUNS_DIR = FIXTURE; });
afterAll(() => {
  if (prevEnv === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prevEnv;
});

function call(run: string) {
  return GET(new Request("http://x"), { params: Promise.resolve({ run }) });
}

describe("transcript route", () => {
  it("serves the complete JSONL file without caching", async () => {
    const res = await call(RUN);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/x-ndjson");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toContain(`${RUN}.transcript.jsonl`);
    expect(body).toContain('"type": "system_prompt"');
  });

  it("sends the raw file with its length to the operator's local stack (BENCH_DEV=1)", async () => {
    process.env.BENCH_DEV = "1";
    try {
      const res = await call(RUN);
      const body = await res.text();
      expect(Number(res.headers.get("Content-Length"))).toBe(Buffer.byteLength(body));
      expect(body).toBe(fs.readFileSync(path.join(FIXTURE, RUN, "transcript.jsonl"), "utf8"));
    } finally {
      delete process.env.BENCH_DEV;
    }
  });

  it("404s malformed ids and runs without a transcript", async () => {
    expect((await call("../../etc/passwd")).status).toBe(404);
    expect((await call(NO_TRANSCRIPT)).status).toBe(404);
  });

  it("rejects traversal ids that would escape the runs dir", async () => {
    for (const bad of [
      "../../etc/passwd",
      "..__..__r1__20260101-000000",
      "spin-cube__..__..__r1__20260101-000300",
      "spin-cube__x__raw__r1__20260101-000300/../../../etc",
      "/etc/passwd__x__raw__r1__20260101-000300",
    ]) {
      const res = await call(bad);
      expect(res.status, `expected 404 for ${bad}`).toBe(404);
    }
  });

  it("409s with the redacted marker when the publish scan withheld the transcript", async () => {
    const res = await call(WITHHELD);
    expect(res.status).toBe(409);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.json()).toEqual({
      reason: "secret-scan",
      pattern: "openrouter-api-key",
      line: 42,
      excerpt: '"authorization": "Bearer sk-or-v1-****REDACTED****"',
    });
  });
});

describe("transcript route redaction (public)", () => {
  const LEAK_RUN = "leak-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000500";
  let dir = "";
  const prev = process.env.BENCH_RUNS_DIR;
  afterEach(() => {
    if (prev === undefined) delete process.env.BENCH_RUNS_DIR;
    else process.env.BENCH_RUNS_DIR = prev;
    delete process.env.BENCH_DEV;
    delete process.env.BENCH_REDACT_CACHE_DIR;
    delete process.env.BENCH_REDACT_CACHE_MB;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function stage(lines: string[]) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tx-redact-"));
    process.env.BENCH_REDACT_CACHE_DIR = path.join(dir, "_cache");
    fs.mkdirSync(path.join(dir, LEAK_RUN));
    fs.writeFileSync(path.join(dir, LEAK_RUN, "transcript.jsonl"), lines.join("\n") + "\n");
    process.env.BENCH_RUNS_DIR = dir;
  }

  it("streams every line through the redaction, keeping one JSON object per line", async () => {
    const lines = [
      JSON.stringify({ type: "tool_result", text: JSON.stringify({ status: "error", message: "File \"C:\\Users\\alice\\Downloads\\Telegram Desktop\\blender-bench-runner-windows\\.runner\\x.py\", line 2" }) }),
      JSON.stringify({ type: "assistant", text: "I am proud of it; lan 192.168.7.21, mail a.b@gmail.com" }),
      JSON.stringify({ type: "status", runner: "Northlab", note: "resumed on Northlab" }),
    ];
    stage(lines);
    const res = await call(LEAK_RUN);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(Number(res.headers.get("Content-Length"))).toBe(Buffer.byteLength(body));
    expect(body).not.toMatch(/alice\\|Telegram|blender-bench-runner|192\.168|gmail|Northlab/);
    expect(body).toContain("I am proud of it");
    const parsed = body.trim().split("\n").map((l) => JSON.parse(l));
    expect(parsed).toHaveLength(3);
    expect(JSON.parse(parsed[0].text).message).toBe('File "<runner>\\.runner\\x.py", line 2');
    expect(parsed[2].runner).toBe("<host>");
    expect(parsed[2].note).toBe("resumed on <host>");
  });

  it("handles a transcript far larger than one chunk without buffering artefacts", async () => {
    const big = "x".repeat(200_000);
    stage(Array.from({ length: 30 }, (_, i) => JSON.stringify({ i, big, p: "C:\\Users\\bob\\a" })));
    const body = await (await call(LEAK_RUN)).text();
    const parsed = body.trim().split("\n").map((l) => JSON.parse(l));
    expect(parsed.map((p) => p.i)).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(parsed.every((p) => p.p === "<home>\\a")).toBe(true);
  });

  it("redacts a file once and serves the cached copy until the file changes", async () => {
    stage([JSON.stringify({ p: "C:\\Users\\bob\\a" })]);
    const first = await (await call(LEAK_RUN)).text();
    const cacheDir = process.env.BENCH_REDACT_CACHE_DIR!;
    const copies = fs.readdirSync(cacheDir);
    expect(copies).toHaveLength(1);
    const copy = path.join(cacheDir, copies[0]);
    // Prove the second response comes from the copy, not a fresh redaction.
    const marker = first.trimEnd() + "\n" + JSON.stringify({ from: "cache" }) + "\n";
    fs.writeFileSync(copy, marker);
    expect(await (await call(LEAK_RUN)).text()).toBe(marker);
    // A changed transcript (new size/mtime) is redacted afresh.
    const file = path.join(dir, LEAK_RUN, "transcript.jsonl");
    fs.appendFileSync(file, JSON.stringify({ p: "/home/carol/x" }) + "\n");
    const fresh = await (await call(LEAK_RUN)).text();
    expect(fresh).toContain("<home>/x");
    expect(fresh).not.toContain("cache");
  });

  it("streams without caching when the cache is off", async () => {
    stage([JSON.stringify({ p: "C:\\Users\\bob\\a" })]);
    process.env.BENCH_REDACT_CACHE_MB = "0";
    const res = await call(LEAK_RUN);
    expect(res.headers.get("Content-Length")).toBeNull();
    expect(JSON.parse((await res.text()).trim()).p).toBe("<home>\\a");
    expect(fs.existsSync(process.env.BENCH_REDACT_CACHE_DIR!)).toBe(false);
  });
});
