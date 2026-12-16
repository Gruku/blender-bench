import { describe, it, expect, vi, beforeEach } from "vitest";

const appended: Record<string, unknown>[] = [];
const cookieJar = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (cookieJar.has(n) ? { value: cookieJar.get(n) } : undefined) }),
}));
vi.mock("@/lib/runsData", () => ({
  listRuns: () => [
    { id: "r1", task: "t1", contestant: "c1", doneDeclared: true, costUsd: 0.1 },
    { id: "r2", task: "t1", contestant: "c2", doneDeclared: true, costUsd: 0.2 },
  ],
}));
vi.mock("@/lib/ratingVotes", () => ({ listRatingVotes: () => [] }));
vi.mock("@/lib/standings", () => ({ buildStandings: () => ({ rows: [] }), rankByRating: () => new Map() }));
vi.mock("@/lib/votesData", () => ({
  appendVote: (v: Record<string, unknown>) => appended.push(v),
  votesPerRun: () => new Map(),
}));

import { POST } from "./route";
import { mintToken } from "@/lib/voteTokens";

const SID = "3f2b8c1e-5a4d-4e3b-9c7a-1d2e3f4a5b6c";
const post = (extra: Record<string, unknown> = {}) =>
  POST(
    new Request("http://x/api/vote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token_a: mintToken("r1"), token_b: mintToken("r2"), winner: "a", ...extra }),
    }),
  );

beforeEach(() => {
  appended.length = 0;
  cookieJar.clear();
});

describe("gallery strip votes", () => {
  it("carry source=gallery and are otherwise the same record a /vote vote writes", async () => {
    const plain = await post();
    const gallery = await post({ source: "gallery" });
    expect(plain.status).toBe(200);
    expect(gallery.status).toBe(200);
    expect(appended).toHaveLength(2);
    const [p, g] = appended;
    expect(g.source).toBe("gallery");
    expect(p).not.toHaveProperty("source");
    const strip = (r: Record<string, unknown>) => {
      const { ts: _ts, session: _s, source: _src, ...rest } = r;
      return rest;
    };
    expect(strip(g)).toEqual(strip(p));
  });
  it("use the normal site cookie (not the embed one) and take no embed host", async () => {
    const res = await post({ source: "gallery", embed_host: "evil.example.com" });
    const c = res.headers.get("set-cookie") ?? "";
    expect(c).toContain("bench_session=");
    expect(c).not.toContain("bench_embed_session");
    expect(appended[0]).not.toHaveProperty("embed_host");
  });
  it("ignore an unknown source value", async () => {
    await post({ source: "somewhere-else" });
    expect(appended[0]).not.toHaveProperty("source");
  });
});
