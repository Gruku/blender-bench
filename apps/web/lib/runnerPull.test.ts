import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashFile, isSafeRelPath, safeRunId, streamToFile } from "./runnerPull";
import { sha } from "./__fixtures__/syncWorld";

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-pull-prims-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("path guards", () => {
  it("accepts benign relative paths and rejects traversal vectors", () => {
    expect(isSafeRelPath("renders/hero.png")).toBe(true);
    expect(isSafeRelPath("metrics.json")).toBe(true);
    expect(isSafeRelPath("../escape")).toBe(false);
    expect(isSafeRelPath("/etc/passwd")).toBe(false);
    expect(isSafeRelPath("C:/Windows")).toBe(false);
    expect(isSafeRelPath("renders\\hero.png")).toBe(false);
    expect(isSafeRelPath("a//b")).toBe(false);
  });

  it("accepts a real run-id shape and rejects paths and reserved names", () => {
    expect(safeRunId("smoke-cube__r1__20260101-000000")).toBe("smoke-cube__r1__20260101-000000");
    expect(safeRunId("../etc__x")).toBeNull();
    expect(safeRunId("a/b__c")).toBeNull();
    expect(safeRunId("a\\b__c")).toBeNull();
    expect(safeRunId("")).toBeNull();
    // reserved dirs and junk can never be written into runs/
    expect(safeRunId(".sync")).toBeNull();
    expect(safeRunId(".pulling")).toBeNull();
    expect(safeRunId("_archive")).toBeNull();
    expect(safeRunId("_archive__x")).toBeNull();
    expect(safeRunId(".hidden__x")).toBeNull();
    expect(safeRunId("no-double-underscore")).toBeNull();
    expect(safeRunId("C:__x")).toBeNull();
  });
});

describe("streamToFile (B-001 bounds)", () => {
  it("writes and hashes a streamed body, reporting progress", async () => {
    const seen: number[] = [];
    const got = await streamToFile(new Response("hello world"), path.join(dir, "a", "f.txt"), 1000, "f.txt", (n) => seen.push(n));
    expect(got).toEqual({ bytes: 11, sha256: sha("hello world") });
    expect(seen.reduce((a, b) => a + b, 0)).toBe(11);
    expect(fs.readFileSync(path.join(dir, "a", "f.txt"), "utf8")).toBe("hello world");
    expect(await hashFile(path.join(dir, "a", "f.txt"))).toBe(sha("hello world"));
  });

  it("rejects an oversized body from content-length without reading it at all", async () => {
    const response = {
      ok: true,
      headers: new Headers({ "content-length": "9000000000" }),
      get body(): never {
        throw new Error("body must not be touched");
      },
    } as unknown as Response;
    await expect(streamToFile(response, path.join(dir, "x"), 1_000_000, "liar.bin")).rejects.toThrow(/too large/);
  });

  it("stops writing once the budget is exceeded by an under-declared body", async () => {
    await expect(streamToFile(new Response("0123456789"), path.join(dir, "y"), 4, "y")).rejects.toThrow(/exceeds/);
  });
});
