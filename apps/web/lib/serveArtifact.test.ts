// User intent: pin the shared HTTP media server's Range behaviour so WebM
// seeking works and both routes share one, tested implementation — 200 full,
// 206 partial with correct Content-Range/Content-Length, 416 for bad ranges,
// and the filename/traversal guards that keep the renders dir sealed.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serveArtifact } from "./serveArtifact";

// 100 bytes with byte[i] === i, so every Content-Range slice is verifiable.
const SIZE = 100;
const BODY = Buffer.from(Array.from({ length: SIZE }, (_, i) => i));

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "serve-artifact-"));
  fs.writeFileSync(path.join(dir, "orbit.webm"), BODY);
  fs.writeFileSync(path.join(dir, "orbit.mp4"), BODY);
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function call(file: string, range?: string) {
  const headers: Record<string, string> = {};
  if (range) headers.Range = range;
  return serveArtifact(dir, file, new Request("http://x", { headers }));
}

async function bytes(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

describe("serveArtifact — mp4", () => {
  it("serves the .mp4 twin as video/mp4 with range support", async () => {
    const res = call("orbit.mp4", "bytes=0-9");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(await bytes(res)).toEqual(BODY.subarray(0, 10));
  });
});

describe("serveArtifact — full response", () => {
  it("streams without a synchronous full-file read and revalidates without a body", async () => {
    const read = vi.spyOn(fs, "readFileSync");
    const res = call("orbit.webm");
    expect(await bytes(res)).toEqual(BODY);
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    const etag = res.headers.get("etag")!;
    const cached = serveArtifact(dir, "orbit.webm", new Request("http://x", { headers: { "If-None-Match": etag } }));
    expect(cached.status).toBe(304); expect(await cached.text()).toBe("");
    expect(cached.headers.get("cache-control")).toContain("private");
  });
  it("serves HEAD without reading media and rejects stale If-Range", async () => {
    const head = serveArtifact(dir, "orbit.webm", new Request("http://x", { method: "HEAD" }));
    expect(head.headers.get("content-length")).toBe("100"); expect(await head.text()).toBe("");
    const res = serveArtifact(dir, "orbit.webm", new Request("http://x", { headers: { Range: "bytes=0-9", "If-Range": '"old"' } }));
    expect(res.status).toBe(200); expect(await bytes(res)).toEqual(BODY);
  });
  it("serves the whole file as 200 with Content-Length and Accept-Ranges", async () => {
    const res = call("orbit.webm");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/webm");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Length")).toBe(String(SIZE));
    expect((await bytes(res)).length).toBe(SIZE);
  });
});

describe("serveArtifact — Range requests", () => {
  it("206s a closed start-end range with exact Content-Range and body", async () => {
    const res = call("orbit.webm", "bytes=0-9");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-9/100");
    expect(res.headers.get("Content-Length")).toBe("10");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect([...(await bytes(res))]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("206s an open-ended range (start to EOF)", async () => {
    const res = call("orbit.webm", "bytes=10-");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 10-99/100");
    expect(res.headers.get("Content-Length")).toBe("90");
    expect((await bytes(res))[0]).toBe(10);
  });

  it("206s a suffix range (last N bytes)", async () => {
    const res = call("orbit.webm", "bytes=-20");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 80-99/100");
    expect(res.headers.get("Content-Length")).toBe("20");
    expect((await bytes(res))[0]).toBe(80);
  });

  it("clamps an end past EOF to the last byte", async () => {
    const res = call("orbit.webm", "bytes=90-500");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 90-99/100");
    expect(res.headers.get("Content-Length")).toBe("10");
  });

  it("416s an unsatisfiable range (start beyond EOF) with Content-Range */size", async () => {
    const res = call("orbit.webm", "bytes=200-300");
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */100");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
  });

  it("416s a garbage / unparseable range header", async () => {
    expect(call("orbit.webm", "bytes=abc").status).toBe(416);
    expect(call("orbit.webm", "rows=0-9").status).toBe(416);
    expect(call("orbit.webm", "bytes=-").status).toBe(416);
  });
});

describe("serveArtifact — filename + traversal guards", () => {
  it("404s a disallowed extension", () => {
    expect(call("metrics.json").status).toBe(404);
  });

  it("404s a traversal / non-basename filename", () => {
    expect(call("..").status).toBe(404);
    expect(call("../orbit.webm").status).toBe(404);
    expect(call("sub/orbit.webm").status).toBe(404);
  });

  it("404s a missing but well-formed filename", () => {
    expect(call("missing.webm").status).toBe(404);
  });
});
