// User intent: pin the dev-PC content hash to the console's (shared vector) and prove the
// sync uploads only when hashes differ, ships exactly the content set, and surfaces failures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildContentZip, ConsoleDownError, contentFiles, diffEntries, readLocalContent, readRemoteContent, syncRunnerContent,
} from "./runnerContent";
import { RunnerUnreachableError } from "./runnerPull";

// Shared with apps/console/tests/test_content.py — change both or neither.
const VECTOR_TREE: Record<string, string> = {
  "tasks/a.md": "alpha\n",
  "tasks/B.md": "beta\n",
  "tasks/_plan.yaml": "plan: 1\n",
  "tasks/_assets/x/ref.txt": "ref",
  "tasks/_assets/x/_fetched/big.bin": "ignored",
  "harness/contestants.yaml": "contestants: []\n",
  "harness/config.toml": "x = 1\n",
};
const VECTOR_HASH = "708c9bf5b1187a94c0bb70d8047854d124290713e0a537f9fbe405046716d2d0";
const VECTOR_FILES = ["harness/contestants.yaml", "tasks/B.md", "tasks/_assets/x/ref.txt", "tasks/_plan.yaml", "tasks/a.md"];

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "content-vector-"));
  for (const [rel, data] of Object.entries(VECTOR_TREE)) {
    const file = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const connection = { url: "http://runner.test:8765", token: "tok", source: "saved" as const };

type Call = { url: string; method: string; headers: Record<string, string>; body?: Uint8Array };

function fakeRunner(remoteHash: string, putResponse?: (body: Uint8Array) => Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method || "GET",
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body as Uint8Array | undefined,
    };
    calls.push(call);
    if (call.method === "GET") return Response.json({ hash: remoteHash, files: 3 });
    return putResponse ? putResponse(call.body!) : Response.json({ hash: VECTOR_HASH, files: VECTOR_FILES.length });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("content set and hash", () => {
  it("matches the shared vector (console computes the same)", () => {
    expect(contentFiles(root)).toEqual(VECTOR_FILES);
    expect(readLocalContent(root).hash).toBe(VECTOR_HASH);
  });

  it("zips exactly the content set, file entries only", () => {
    const entries = unzipSync(buildContentZip(readLocalContent(root)));
    expect(Object.keys(entries).sort()).toEqual([...VECTOR_FILES].sort());
    expect(new TextDecoder().decode(entries["tasks/a.md"])).toBe("alpha\n");
  });
});

describe("syncRunnerContent", () => {
  it("does not upload when hashes match", async () => {
    const { calls, fetchImpl } = fakeRunner(VECTOR_HASH);
    const result = await syncRunnerContent({ fetchImpl, connection, repoRoot: root });
    expect(result).toEqual({ synced: false, hash: VECTOR_HASH, files: 5, runner: "http://runner.test:8765", diff: null });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://runner.test:8765/api/content?entries=1");
    expect(calls[0].headers["x-blender-bench-token"]).toBe("tok");
  });

  it("uploads the zip with the token when hashes differ", async () => {
    const { calls, fetchImpl } = fakeRunner("stale");
    const result = await syncRunnerContent({ fetchImpl, connection, repoRoot: root });
    expect(result.synced).toBe(true);
    expect(result.hash).toBe(VECTOR_HASH);
    const put = calls[1];
    expect(put.method).toBe("PUT");
    expect(put.headers["content-type"]).toBe("application/zip");
    expect(put.headers["x-blender-bench-token"]).toBe("tok");
    expect(Object.keys(unzipSync(put.body!)).sort()).toEqual([...VECTOR_FILES].sort());
  });

  it("surfaces the runner's refusal", async () => {
    const { fetchImpl } = fakeRunner("stale", () => Response.json({ error: "duplicate entry" }, { status: 400 }));
    await expect(syncRunnerContent({ fetchImpl, connection, repoRoot: root }))
      .rejects.toThrow("content upload refused (400): duplicate entry");
  });

  it("fails when the runner's hash still differs after upload", async () => {
    const { fetchImpl } = fakeRunner("stale", () => Response.json({ hash: "other", files: 5 }));
    await expect(syncRunnerContent({ fetchImpl, connection, repoRoot: root })).rejects.toThrow("still differs");
  });

  it("names an old runner without the endpoint", async () => {
    const fetchImpl = (async () => new Response("not found", { status: 404 })) as typeof fetch;
    await expect(syncRunnerContent({ fetchImpl, connection, repoRoot: root })).rejects.toThrow("no content sync");
  });

  it("throws RunnerUnreachableError when the runner is down", async () => {
    const fetchImpl = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    await expect(syncRunnerContent({ fetchImpl, connection, repoRoot: root }))
      .rejects.toBeInstanceOf(RunnerUnreachableError);
  });
});

describe("diffEntries", () => {
  it("lists added, changed and removed, sorted", () => {
    const d = diffEntries({ "tasks/b": "2", "tasks/a": "1", "tasks/n": "9" }, { "tasks/a": "x", "tasks/b": "2", "tasks/gone": "3" });
    expect(d).toEqual({ added: ["tasks/n"], changed: ["tasks/a"], removed: ["tasks/gone"], total: 3, truncated: false });
  });
  it("caps lists at 20 and flags truncation", () => {
    const local: Record<string, string> = {};
    for (let i = 0; i < 25; i++) local[`tasks/f${String(i).padStart(2, "0")}`] = "1";
    const d = diffEntries(local, {});
    expect(d.added).toHaveLength(20);
    expect(d.total).toBe(25);
    expect(d.truncated).toBe(true);
  });
});

describe("richer sync results", () => {
  it("returns a diff from entries, and written/deleted from the PUT", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      if ((init?.method || "GET") === "GET") {
        return Response.json({ hash: "stale", files: 1, entries: { "tasks/a.md": "old", "tasks/zz.md": "x" } });
      }
      return Response.json({ hash: VECTOR_HASH, files: 5, written: ["tasks/a.md"], deleted: ["tasks/zz.md"] });
    }) as typeof fetch;
    const r = await syncRunnerContent({ fetchImpl, connection, repoRoot: root });
    expect(calls[0]).toContain("entries=1");
    expect(r.written).toEqual(["tasks/a.md"]);
    expect(r.deleted).toEqual(["tasks/zz.md"]);
    expect(r.diff?.removed).toEqual(["tasks/zz.md"]);
    expect(r.diff?.changed).toEqual(["tasks/a.md"]);
  });

  it("works against an old console (no entries/new fields): diff null", async () => {
    const { fetchImpl } = fakeRunner("stale");
    const r = await syncRunnerContent({ fetchImpl, connection, repoRoot: root });
    expect(r.synced).toBe(true);
    expect(r.diff).toBeNull();
    const remote = await readRemoteContent({ fetchImpl, connection });
    expect(remote.package_revision).toBeNull();
    expect(remote.entries).toBeUndefined();
  });
});

describe("readRemoteContent failures", () => {
  it("503 runner offline is RunnerUnreachableError", async () => {
    const fetchImpl = (async () => Response.json({ error: "runner offline" }, { status: 503 })) as typeof fetch;
    await expect(readRemoteContent({ fetchImpl, connection })).rejects.toBeInstanceOf(RunnerUnreachableError);
  });
  it("a timeout is RunnerUnreachableError", async () => {
    const fetchImpl = (async () => { throw new DOMException("timed out", "TimeoutError"); }) as typeof fetch;
    await expect(readRemoteContent({ fetchImpl, connection })).rejects.toBeInstanceOf(RunnerUnreachableError);
  });
  it("502 console unreachable is ConsoleDownError", async () => {
    const fetchImpl = (async () => new Response("console unreachable: refused", { status: 502 })) as typeof fetch;
    await expect(readRemoteContent({ fetchImpl, connection })).rejects.toBeInstanceOf(ConsoleDownError);
  });
  it("other 502 is RunnerUnreachableError", async () => {
    const fetchImpl = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
    await expect(readRemoteContent({ fetchImpl, connection })).rejects.toBeInstanceOf(RunnerUnreachableError);
  });
});
