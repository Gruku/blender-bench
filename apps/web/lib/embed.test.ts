import { describe, it, expect } from "vitest";
import {
  EMBED_HEIGHT_MESSAGE, embedAncestors, embedHostFrom, embedQuery, embedSnippet, framingHeaders, heightMessage,
  isEmbedWidgetPath, isSessionId, parseEmbedParams, sanitizeEmbedHost,
} from "./embed";

describe("parseEmbedParams", () => {
  it("accepts an animated version's task id (it carries a ~)", () => {
    expect(parseEmbedParams({ task: "goldfish-bowl~animate" }).task).toBe("goldfish-bowl~animate");
    expect(parseEmbedParams({ task: "a/b" }).task).toBeNull();
  });
  it("defaults: all tasks, dark, not compact, autoplay off, no id", () => {
    expect(parseEmbedParams({})).toEqual({ task: null, theme: "dark", compact: false, autoplay: false, id: null });
  });
  it("reads every option from a record or URLSearchParams", () => {
    const want = { task: "goldfish-bowl", theme: "light", compact: true, autoplay: true, id: "bb_1" };
    expect(parseEmbedParams({ task: "goldfish-bowl", theme: "light", compact: "1", autoplay: "true", id: "bb_1" })).toEqual(want);
    expect(parseEmbedParams(new URLSearchParams("task=goldfish-bowl&theme=light&compact=1&autoplay=1&id=bb_1"))).toEqual(want);
  });
  it("takes the first of repeated params and falls back on junk", () => {
    expect(parseEmbedParams({ theme: ["light", "dark"] }).theme).toBe("light");
    const p = parseEmbedParams({ task: "../etc/passwd", theme: "neon", compact: "yes", autoplay: "0", id: "a b" });
    expect(p).toEqual({ task: null, theme: "dark", compact: false, autoplay: false, id: null });
  });
  it("embedQuery omits defaults and round-trips", () => {
    expect(embedQuery({})).toBe("");
    const p = { task: "t1", theme: "light" as const, compact: true, autoplay: false, id: "x" };
    expect(embedQuery(p)).toBe("?task=t1&theme=light&compact=1&id=x");
    expect(parseEmbedParams(new URLSearchParams(embedQuery(p)))).toEqual(p);
  });
});

describe("height message", () => {
  it("rounds up and never goes negative", () => {
    expect(heightMessage(512.2, "bb1")).toEqual({ type: EMBED_HEIGHT_MESSAGE, height: 513, id: "bb1" });
    expect(heightMessage(-4, null).height).toBe(0);
  });
});

describe("host and session sanitising", () => {
  it("embedHostFrom keeps only a lowercase hostname", () => {
    expect(embedHostFrom("https://Portfolio.Example.com/work?x=1")).toBe("portfolio.example.com");
    expect(embedHostFrom("https://example.com:8443")).toBe("example.com");
    expect(embedHostFrom("")).toBeUndefined();
    expect(embedHostFrom(42)).toBeUndefined();
  });
  it("sanitizeEmbedHost rejects anything that is not a hostname", () => {
    expect(sanitizeEmbedHost("my.site.dev")).toBe("my.site.dev");
    expect(sanitizeEmbedHost('x"}\n{"a":1')).toBeUndefined();
    expect(sanitizeEmbedHost("a b")).toBeUndefined();
    expect(sanitizeEmbedHost("x".repeat(300))).toBeUndefined();
  });
  it("isSessionId accepts only uuids", () => {
    expect(isSessionId("3f2b8c1e-5a4d-4e3b-9c7a-1d2e3f4a5b6c")).toBe(true);
    expect(isSessionId("not-a-uuid")).toBe(false);
    expect(isSessionId(undefined)).toBe(false);
  });
});

describe("framing headers", () => {
  it("only /embed/<something> is a widget path", () => {
    expect(isEmbedWidgetPath("/embed/vote")).toBe(true);
    expect(isEmbedWidgetPath("/embed")).toBe(false);
    expect(isEmbedWidgetPath("/embed/")).toBe(false);
    expect(isEmbedWidgetPath("/embedded")).toBe(false);
    expect(isEmbedWidgetPath("/vote")).toBe(false);
  });
  it("the widget is framable by anyone by default and never sends X-Frame-Options", () => {
    const h = framingHeaders("/embed/vote", undefined);
    expect(h["Content-Security-Policy"]).toBe("frame-ancestors *");
    expect(h["X-Frame-Options"]).toBeUndefined();
  });
  it("every other route refuses cross-site framing", () => {
    for (const p of ["/", "/vote", "/leaderboard", "/embed", "/runs/abc", "/embedded"]) {
      const h = framingHeaders(p, "https://a.example");
      expect(h["X-Frame-Options"]).toBe("SAMEORIGIN");
      expect(h["Content-Security-Policy"]).toBe("frame-ancestors 'self'");
    }
  });
  it("BENCH_EMBED_ANCESTORS restricts the widget; bad tokens are dropped, nothing valid fails closed", () => {
    expect(embedAncestors("https://me.dev, https://*.me.dev  http://localhost:3064")).toBe("https://me.dev https://*.me.dev http://localhost:3064");
    // A ";" or newline can never survive, so no second directive or header can be smuggled in.
    expect(embedAncestors("https://me.dev; script-src *")).not.toMatch(/[;\r\n]/);
    expect(embedAncestors("https://me.dev; script-src *")).not.toContain("https://me.dev;");
    expect(embedAncestors("https://me.dev\r\nX-Evil: 1")).not.toMatch(/[;\r\n]/);
    expect(embedAncestors("")).toBe("*");
    expect(embedAncestors("   ")).toBe("*");
    expect(embedAncestors("javascript:alert(1);")).toBe("'none'");
  });
});

describe("embedSnippet", () => {
  const base = { origin: "https://bench.example/", params: { compact: true }, height: 760, maxWidth: "1200px" };
  it("builds an accessible, lazy iframe plus the resize script that matches the widget id", () => {
    const s = embedSnippet({ ...base, autoResize: true });
    expect(s).toContain('src="https://bench.example/embed/vote?compact=1&amp;id=bb1"');
    expect(s).toContain('title="');
    expect(s).toContain('loading="lazy"');
    expect(s).toContain("max-width:1200px;");
    expect(s).toContain('e.origin !== "https://bench.example"');
    expect(s).toContain(EMBED_HEIGHT_MESSAGE);
    expect(s).toContain('d.id !== "bb1"');
  });
  it("without auto-resize there is no script and no id", () => {
    const s = embedSnippet({ ...base, autoResize: false });
    expect(s).not.toContain("<script>");
    expect(s).not.toContain("id=bb1");
  });
  it("ignores a max-width that is not a plain CSS length", () => {
    expect(embedSnippet({ ...base, maxWidth: "1px;background:url(x)", autoResize: false })).not.toContain("max-width");
  });
});
