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

describe("embed votes", () => {
  it("are tagged source=embed with the embedding host and still counted like any vote", async () => {
    const res = await post({ source: "embed", embed_host: "Portfolio.Example.com" });
    expect(res.status).toBe(200);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ task: "t1", run_a: "r1", run_b: "r2", winner: "a", source: "embed", embed_host: "portfolio.example.com" });
  });
  it("drop a host that is not a hostname instead of logging it", async () => {
    await post({ source: "embed", embed_host: 'evil"}\n{"x":1' });
    expect(appended[0].source).toBe("embed");
    expect(appended[0]).not.toHaveProperty("embed_host");
  });
  it("set a third-party-capable cookie (SameSite=None; Secure; Partitioned), separate from the site cookie", async () => {
    const res = await post({ source: "embed" });
    const c = res.headers.get("set-cookie") ?? "";
    expect(c).toContain("bench_embed_session=");
    expect(c).not.toContain("bench_session=");
    expect(c).toMatch(/SameSite=none/i);
    expect(c).toMatch(/Secure/i);
    expect(c).toMatch(/Partitioned/i);
    expect(c).toMatch(/HttpOnly/i);
  });
  it("use the cookie session when it came back, else the client's stored voter id, else a fresh one", async () => {
    cookieJar.set("bench_embed_session", "cookie-session");
    const withCookie = await post({ source: "embed", session_hint: SID });
    expect(appended[0].session).toBe("cookie-session");
    expect(withCookie.headers.get("set-cookie")).toBeNull();

    cookieJar.clear();
    await post({ source: "embed", session_hint: SID });
    expect(appended[1].session).toBe(SID);

    await post({ source: "embed", session_hint: "not-a-uuid" });
    expect(appended[2].session).not.toBe("not-a-uuid");
    expect(String(appended[2].session)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("normal votes are unchanged", () => {
  it("carry no source/embed_host and keep the lax first-party cookie; a stray hint is ignored", async () => {
    const res = await post({ embed_host: "x.com", session_hint: SID });
    expect(appended[0]).not.toHaveProperty("source");
    expect(appended[0]).not.toHaveProperty("embed_host");
    expect(appended[0].session).not.toBe(SID);
    const c = res.headers.get("set-cookie") ?? "";
    expect(c).toContain("bench_session=");
    expect(c).toMatch(/SameSite=lax/i);
    expect(c).not.toMatch(/Partitioned/i);
  });
});
