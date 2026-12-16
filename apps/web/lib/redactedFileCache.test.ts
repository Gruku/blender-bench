// User intent: the redacted-copy cache must generate once per file version (even under concurrent requests)
// and stay under its byte cap by dropping the least recently used copies.
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evictToCap, openRedactedCopy, pinCount, redactedCopy, sweepStalePartials } from "./redactedFileCache";

let dir = "";
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

describe("redactedCopy", () => {
  it("runs the transform once for concurrent requests and reuses the copy", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
    const src = path.join(dir, "t.jsonl");
    fs.writeFileSync(src, "a\nb\n");
    const env = { BENCH_REDACT_CACHE_DIR: path.join(dir, "c") };
    let calls = 0;
    const upper = (line: string) => { calls += 1; return line.toUpperCase(); };
    const [one, two] = await Promise.all([redactedCopy(src, upper, "s", env), redactedCopy(src, upper, "s", env)]);
    expect(one).toBe(two);
    expect(fs.readFileSync(one!, "utf8")).toBe("A\nB\n");
    expect(calls).toBe(2);
    await redactedCopy(src, upper, "s", env);
    expect(calls).toBe(2);
    // A different salt (rules or terms changed) is a different copy.
    await redactedCopy(src, upper, "other", env);
    expect(calls).toBe(4);
  });

  it("returns null when caching is off or the file is bigger than the cap", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
    const src = path.join(dir, "t.jsonl");
    fs.writeFileSync(src, "x".repeat(2 * 1024 * 1024));
    expect(await redactedCopy(src, (l) => l, "s", { BENCH_REDACT_CACHE_DIR: dir, BENCH_REDACT_CACHE_MB: "0" })).toBeNull();
    expect(await redactedCopy(src, (l) => l, "s", { BENCH_REDACT_CACHE_DIR: dir, BENCH_REDACT_CACHE_MB: "1" })).toBeNull();
  });

  it("evicts least recently used copies down to the cap", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
    for (const [name, age] of [["old", 300], ["mid", 200], ["new", 100]] as const) {
      const file = path.join(dir, name + ".jsonl");
      fs.writeFileSync(file, "x".repeat(1000));
      const t = new Date(Date.now() - age * 1000);
      fs.utimesSync(file, t, t);
    }
    evictToCap(dir, 2000);
    expect(fs.readdirSync(dir).sort()).toEqual(["mid.jsonl", "new.jsonl"]);
  });

  it("never evicts a copy that is being read, and frees it once the reader is done", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
    const src = path.join(dir, "t.jsonl");
    fs.writeFileSync(src, "a\n");
    const env = { BENCH_REDACT_CACHE_DIR: path.join(dir, "c") };
    const copy = (await openRedactedCopy(src, (l) => l.toUpperCase(), "s", env))!;
    const file = (await redactedCopy(src, (l) => l, "s", env))!;
    expect(pinCount(file)).toBe(1);
    evictToCap(env.BENCH_REDACT_CACHE_DIR, 0);
    expect(fs.existsSync(file)).toBe(true);
    expect(await new Response(copy.body).text()).toBe("A\n");
    expect(copy.size).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pinCount(file)).toBe(0);
    evictToCap(env.BENCH_REDACT_CACHE_DIR, 0);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("makes the copy again when it vanished before it was opened", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
    const src = path.join(dir, "t.jsonl");
    fs.writeFileSync(src, "a\n");
    const env = { BENCH_REDACT_CACHE_DIR: path.join(dir, "c") };
    fs.rmSync((await redactedCopy(src, (l) => l, "s", env))!);
    const copy = (await openRedactedCopy(src, (l) => l + "!", "s", env))!;
    expect(await new Response(copy.body).text()).toBe("a!\n");
  });

  it("deletes stale .partial files once, keeping live ones", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
    const stale = path.join(dir, "x.1.aa.partial");
    const live = path.join(dir, "y.1.bb.partial");
    fs.writeFileSync(stale, "half");
    fs.writeFileSync(live, "half");
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    sweepStalePartials(dir);
    expect(fs.readdirSync(dir)).toEqual(["y.1.bb.partial"]);
  });

  it("keeps the byte cap when copies are written concurrently", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
    const env = { BENCH_REDACT_CACHE_DIR: path.join(dir, "c"), BENCH_REDACT_CACHE_MB: "1" };
    const line = "x".repeat(999) + "\n";
    const sources = [0, 1, 2].map((i) => {
      const src = path.join(dir, "t" + i + ".jsonl");
      fs.writeFileSync(src, line.repeat(450)); // 450 KB each; two fit in 1 MiB, three do not
      return src;
    });
    const copies = await Promise.all(sources.map((src) => redactedCopy(src, (l) => l, "s", env)));
    expect(copies.filter(Boolean)).toHaveLength(2);
    const total = fs.readdirSync(env.BENCH_REDACT_CACHE_DIR).reduce((sum, name) => sum + fs.statSync(path.join(env.BENCH_REDACT_CACHE_DIR, name)).size, 0);
    expect(total).toBeLessThanOrEqual(1024 * 1024);
  });
});
