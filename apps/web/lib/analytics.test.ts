import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { adminAuthorized, parseVisit, readAnalytics, recordVisit } from "./analytics";
import { POST } from "@/app/api/analytics/route";
import { GET } from "@/app/api/admin/stats/route";

let root: string;
const secret = "local-test-token-0123456789-abcdef-0123456789";
const origin = "https://bench.test";
const event = () => ({ id: randomUUID(), visit: randomUUID(), page: "/", referrer: "www.reddit.com", landing: true });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-analytics-"));
  vi.stubEnv("BENCH_DATA_DIR", root); vi.stubEnv("BENCH_ADMIN_TOKEN", secret);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

describe("analytics", () => {
  it("rejects secrets when disabled, short, absent or incorrect", () => {
    expect(adminAuthorized(null)).toBe(false);
    expect(adminAuthorized("Bearer wrong")).toBe(false);
    expect(adminAuthorized(`Bearer ${secret}`)).toBe(true);
    vi.stubEnv("BENCH_ADMIN_TOKEN", "short");
    expect(adminAuthorized("Bearer short")).toBe(false);
    vi.stubEnv("BENCH_ADMIN_TOKEN", "");
    expect(adminAuthorized("Bearer ")).toBe(false);
  });
  it("accepts only public paths and host-only referrers", () => {
    expect(parseVisit(event(), origin)?.referrer).toBe("www.reddit.com");
    for (const page of ["/admin", "/dev/evals", "/?token=secret", "/runs/../../admin", "https://evil.test"])
      expect(parseVisit({ ...event(), page }, origin)).toBeNull();
    expect(parseVisit({ ...event(), page: "/tasks/arm~animate" }, origin)?.page).toBe("/tasks/arm~animate");
    expect(parseVisit({ ...event(), page: "/runs/arm~animate__sonnet-5__r1__20261130-110000" }, origin)).not.toBeNull();
    expect(parseVisit({ ...event(), referrer: "reddit.com/private?secret=x" }, origin)).toBeNull();
    expect(parseVisit({ ...event(), visit: "unbounded-user-text" }, origin)).toBeNull();
  });
  it("serializes concurrent writes, deduplicates delivery and hashes visit IDs", async () => {
    const first = event();
    const events = Array.from({ length: 100 }, (_, i) => ({ ...first, id: randomUUID(), page: i % 2 ? "/vote" : "/", landing: i === 0 }));
    const now = Date.UTC(2026, 8, 5, 12);
    expect((await Promise.all(events.map(e => recordVisit(e, root, now)))).every(Boolean)).toBe(true);
    await recordVisit(events[0], root, now);
    const stats = await readAnalytics(30, root, now);
    expect(stats.views).toBe(100); expect(stats.visits).toBe(1);
    expect(stats.pages.map(p => p.count)).toEqual([50, 50]);
    expect(stats.referrers).toEqual([{ name: "www.reddit.com", count: 1 }]);
    expect(fs.readFileSync(path.join(root, "analytics/2026-09-05.jsonl"), "utf8")).not.toContain(first.visit);
  }, 15_000); // Real serialized disk writes can contend with parallel Windows builds.
  it("keeps a valid landing campaign tag and drops invalid or non-landing ones", async () => {
    expect(parseVisit({ ...event(), campaign: "reddit/r-openai" }, origin)?.campaign).toBe("reddit/r-openai");
    for (const campaign of ["Reddit/r-openai", "a b", "x/y/z", "<script>", "a".repeat(41), 7])
      expect(parseVisit({ ...event(), campaign }, origin)?.campaign).toBeNull();
    expect(parseVisit({ ...event(), landing: false, campaign: "reddit/r-openai" }, origin)?.campaign).toBeNull();
    const now = Date.UTC(2026, 10, 18, 12);
    for (const campaign of ["reddit/r-openai", "reddit/r-openai", "reddit/r-claudeai"])
      await recordVisit(parseVisit({ ...event(), campaign }, origin)!, root, now);
    await recordVisit(parseVisit(event(), origin)!, root, now);
    const stats = await readAnalytics(30, root, now);
    expect(stats.campaigns).toEqual([{ name: "reddit/r-openai", count: 2 }, { name: "reddit/r-claudeai", count: 1 }]);
    expect(fs.readFileSync(path.join(root, "analytics/2026-11-18.jsonl"), "utf8").match(/"campaign"/g)).toHaveLength(3);
  });
  it("retains 90 days and leaves unrelated files alone", async () => {
    fs.mkdirSync(path.join(root, "analytics"));
    fs.writeFileSync(path.join(root, "analytics/2020-01-01.jsonl"), "{}");
    fs.writeFileSync(path.join(root, "analytics/notes.txt"), "keep");
    await recordVisit(event(), root);
    expect(fs.existsSync(path.join(root, "analytics/2020-01-01.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(root, "analytics/notes.txt"))).toBe(true);
  });
  it("never exposes statistics to unauthenticated clients", async () => {
    expect((await GET(new Request(origin + "/api/admin/stats"))).status).toBe(401);
    const res = await GET(new Request(origin + "/api/admin/stats", { headers: { Authorization: `Bearer ${secret}` } }));
    expect(res.status).toBe(200); expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect((await res.json()).views).toBe(0);
  });
  it("bounds input, rejects cross-origin requests and ignores opted-out/bot traffic", async () => {
    const send = (body: string, extra: Record<string, string> = {}) => POST(new Request(origin + "/api/analytics", { method: "POST", headers: { origin, ...extra }, body }));
    expect((await send(JSON.stringify(event()), { origin: "https://evil.test" })).status).toBe(403);
    expect((await send("x".repeat(1025))).status).toBe(413);
    expect((await send("not-json")).status).toBe(400);
    for (const extra of [{ dnt: "1" }, { "sec-gpc": "1" }, { "user-agent": "Googlebot" }]) expect((await send(JSON.stringify(event()), extra)).status).toBe(204);
    expect((await readAnalytics()).views).toBe(0);
    expect((await send(JSON.stringify(event()))).status).toBe(204);
    expect((await readAnalytics()).views).toBe(1);
  });
  it("accepts the configured public origin behind an internal reverse proxy URL", async () => {
    vi.stubEnv("BENCH_SITE_ORIGIN", origin);
    const res = await POST(new Request("http://localhost:3000/api/analytics", { method: "POST", headers: { origin }, body: JSON.stringify(event()) }));
    expect(res.status).toBe(204); expect((await readAnalytics()).views).toBe(1);
  });
});
