import { describe, it, expect, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { middleware, config } from "./middleware";

const call = (path: string) => middleware(new NextRequest(`http://localhost${path}`));

afterEach(() => {
  delete process.env.BENCH_EMBED_ANCESTORS;
});

describe("framing headers per route", () => {
  it("/embed/vote can be framed by any site by default (no X-Frame-Options)", () => {
    const res = call("/embed/vote?compact=1");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors *");
    expect(res.headers.get("x-frame-options")).toBeNull();
  });
  it("BENCH_EMBED_ANCESTORS is read per request", () => {
    process.env.BENCH_EMBED_ANCESTORS = "https://me.dev";
    expect(call("/embed/vote").headers.get("content-security-policy")).toBe("frame-ancestors https://me.dev");
  });
  it.each(["/", "/vote", "/leaderboard", "/gallery", "/embed", "/runs/some-run"])("%s refuses framing by other sites", (p) => {
    const res = call(p);
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  });
  it("the matcher skips assets and the API", () => {
    const re = new RegExp("^" + config.matcher[0].replace(/\(\?!/g, "(?!") + "$");
    expect(re.test("/_next/static/x.js")).toBe(false);
    expect(re.test("/api/vote")).toBe(false);
    expect(re.test("/favicon.ico")).toBe(false);
    expect(re.test("/embed/vote")).toBe(true);
    expect(re.test("/vote")).toBe(true);
    expect(re.test("/")).toBe(true);
  });
});
