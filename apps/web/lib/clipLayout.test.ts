import { describe, it, expect } from "vitest";
import {
  computeLayout,
  clipFilename,
  clipReproCommand,
  sanitizeToken,
  taskIntersection,
  CLIP_W,
  CLIP_H,
  FOURWAY_W,
  FOURWAY_H,
  layoutForPanels,
  splitPanelLabel,
  type Rect,
} from "./clipLayout";

const contains = (outer: Rect, inner: Rect) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("computeLayout", () => {
  const L = computeLayout();

  it("defaults to the 9:16 vertical frame", () => {
    expect(L.w).toBe(CLIP_W);
    expect(L.h).toBe(CLIP_H);
    expect(CLIP_W / CLIP_H).toBeCloseTo(9 / 16, 3);
  });

  it("stacks masthead, bl-frame and watermark down the canvas", () => {
    const canvas: Rect = { x: 0, y: 0, w: L.w, h: L.h };
    expect(contains(canvas, L.header)).toBe(true);
    expect(contains(canvas, L.frame)).toBe(true);
    expect(contains(canvas, L.watermark)).toBe(true);
    // The bl-frame sits between the masthead and the watermark.
    expect(L.frame.y).toBeGreaterThanOrEqual(L.header.y + L.header.h);
    expect(L.frame.y + L.frame.h).toBeLessThanOrEqual(L.watermark.y);
  });

  it("nests the bl-title and bl-app (with its hdr strip) inside the frame", () => {
    expect(contains(L.frame, L.title)).toBe(true);
    expect(contains(L.frame, L.app)).toBe(true);
    expect(contains(L.app, L.appHdr)).toBe(true);
    // Title bar sits above the app window, no overlap.
    expect(overlaps(L.title, L.app)).toBe(false);
    for (const p of L.panels) {
      expect(overlaps(L.appHdr, p.header)).toBe(false);
    }
  });

  it("stacks two non-overlapping, equal-size panels inside the app window", () => {
    const [a, b] = L.panels;
    for (const p of L.panels) {
      expect(contains(L.app, p.header)).toBe(true);
      expect(contains(L.app, p.viewport)).toBe(true);
    }
    expect(overlaps(a.viewport, b.viewport)).toBe(false);
    // Both panels' viewports are identical in size (one shared offscreen renderer).
    expect(a.viewport.w).toBe(b.viewport.w);
    expect(a.viewport.h).toBe(b.viewport.h);
  });

  it("orders header → chips → viewport within each panel, inset top-right", () => {
    for (const p of L.panels) {
      expect(p.chips.y).toBeGreaterThanOrEqual(p.header.y + p.header.h);
      expect(p.viewport.y).toBeGreaterThanOrEqual(p.chips.y + p.chips.h);
      expect(overlaps(p.header, p.viewport)).toBe(false);
      expect(overlaps(p.chips, p.viewport)).toBe(false);
      expect(contains(p.viewport, p.inset)).toBe(true);
      expect(p.inset.x + p.inset.w).toBeLessThanOrEqual(p.viewport.x + p.viewport.w);
      expect(p.inset.x).toBeGreaterThan(p.viewport.x + p.viewport.w / 2);
    }
  });

  it("scales to a different canvas size", () => {
    const L2 = computeLayout(540, 960);
    expect(L2.w).toBe(540);
    expect(L2.h).toBe(960);
    expect(contains({ x: 0, y: 0, w: 540, h: 960 }, L2.panels[1].viewport)).toBe(true);
  });

  it("has no reference band unless asked", () => {
    expect(L.reference).toBeNull();
  });

  it("puts a reference band between the app header and the panels, shrinking both equally", () => {
    const R = computeLayout(1080, 1920, { reference: true });
    const band = R.reference!;
    expect(contains(R.app, band)).toBe(true);
    expect(band.y).toBeGreaterThanOrEqual(R.appHdr.y + R.appHdr.h);
    for (const p of R.panels) expect(overlaps(band, p.header)).toBe(false);
    expect(R.panels[0].header.y).toBeGreaterThanOrEqual(band.y + band.h);
    expect(R.panels[0].viewport.h).toBe(R.panels[1].viewport.h);
    expect(R.panels[0].viewport.h).toBeLessThan(L.panels[0].viewport.h);
    expect(contains(R.app, R.panels[1].viewport)).toBe(true);
  });
});

describe("computeLayout 4-up", () => {
  for (const withRef of [false, true]) {
    describe(withRef ? "with reference column" : "without reference", () => {
      const F = computeLayout(undefined, undefined, { panels: 4, reference: withRef });
      it("is 1920x1080 landscape with four panels nested in the app window", () => {
        expect(F.w).toBe(FOURWAY_W);
        expect(F.h).toBe(FOURWAY_H);
        expect(F.kind).toBe("grid4");
        expect(F.panels).toHaveLength(4);
        expect(contains(F.frame, F.app)).toBe(true);
        expect(contains(F.app, F.appHdr)).toBe(true);
        expect(F.frame.y + F.frame.h).toBeLessThanOrEqual(F.watermark.y);
        for (const p of F.panels) {
          expect(contains(F.app, p.header)).toBe(true);
          expect(contains(F.app, p.viewport)).toBe(true);
          expect(contains(p.viewport, p.inset)).toBe(true);
          expect(overlaps(F.appHdr, p.header)).toBe(false);
          expect(p.chips.y).toBeGreaterThanOrEqual(p.header.y + p.header.h);
          expect(p.viewport.y).toBeGreaterThanOrEqual(p.chips.y + p.chips.h);
        }
      });
      it("never overlaps panels and keeps all viewports the same size", () => {
        const whole = (p: (typeof F.panels)[number]): Rect => ({
          x: p.header.x,
          y: p.header.y,
          w: p.header.w,
          h: p.viewport.y + p.viewport.h - p.header.y,
        });
        for (let i = 0; i < 4; i++) {
          for (let j = i + 1; j < 4; j++) expect(overlaps(whole(F.panels[i]), whole(F.panels[j]))).toBe(false);
          expect(F.panels[i].viewport.w).toBe(F.panels[0].viewport.w);
          expect(F.panels[i].viewport.h).toBe(F.panels[0].viewport.h);
        }
        // Row-major 2x2.
        expect(F.panels[1].viewport.x).toBeGreaterThan(F.panels[0].viewport.x);
        expect(F.panels[2].viewport.y).toBeGreaterThan(F.panels[0].viewport.y);
        expect(F.panels[2].viewport.x).toBe(F.panels[0].viewport.x);
      });
      it(withRef ? "puts the reference column left of the grid, not overlapping it" : "has no reference", () => {
        if (!withRef) return expect(F.reference).toBeNull();
        const ref = F.reference!;
        expect(contains(F.app, ref)).toBe(true);
        expect(overlaps(ref, F.appHdr)).toBe(false);
        for (const p of F.panels) {
          expect(overlaps(ref, p.header)).toBe(false);
          expect(overlaps(ref, p.viewport)).toBe(false);
          expect(p.header.x).toBeGreaterThanOrEqual(ref.x + ref.w);
        }
      });
    });
  }

  it("makes viewports narrower when the reference column is present", () => {
    const a = computeLayout(undefined, undefined, { panels: 4 });
    const b = computeLayout(undefined, undefined, { panels: 4, reference: true });
    expect(b.panels[0].viewport.w).toBeLessThan(a.panels[0].viewport.w);
  });

  it("layoutForPanels picks by count and rejects others", () => {
    expect(layoutForPanels(2, false).w).toBe(CLIP_W);
    expect(layoutForPanels(4, false).w).toBe(FOURWAY_W);
    const T = layoutForPanels(3, true);
    expect(T.kind).toBe("grid3");
    expect(T.panels).toHaveLength(3);
    // The card takes the bottom-right cell, the same size as a panel, and doesn't overlap any.
    const card = T.card!;
    expect(T.reference).toEqual(card);
    expect(card.w).toBe(T.panels[0].header.w);
    expect(card.x).toBe(T.panels[1].header.x);
    expect(card.y).toBeGreaterThan(T.panels[2].header.y - 1);
    for (const p of T.panels) expect(p.viewport.x + p.viewport.w <= card.x || p.viewport.y + p.viewport.h <= card.y).toBe(true);
    expect(() => layoutForPanels(1, false)).toThrow(/2, 3, 4 or 5/);
  });

  it("leaves the 2-way layout shape unchanged", () => {
    const L = computeLayout();
    expect(L.kind).toBe("stack2");
    expect(L.panels).toHaveLength(2);
    expect(L.header.h).toBe(176);
    expect(L.panels[0].viewport.x).toBe(L.appHdr.x);
    expect(L.panels[0].viewport.w).toBe(L.appHdr.w);
  });
});

describe("computeLayout 5-up", () => {
  for (const withRef of [false, true]) {
    it(`${withRef ? "with" : "without"} a reference: 5 equal viewports + a card cell, no overlaps`, () => {
      const F = computeLayout(undefined, undefined, { panels: 5, reference: withRef });
      expect(F.kind).toBe("grid5");
      expect(F.w).toBe(FOURWAY_W);
      expect(F.panels).toHaveLength(5);
      const card = F.card!;
      expect(contains(F.app, card)).toBe(true);
      // The card is the bottom-right cell; the reference (if any) IS that cell.
      expect(F.reference).toEqual(withRef ? card : null);
      expect(card.x).toBeGreaterThan(F.panels[4].viewport.x);
      expect(card.y).toBeGreaterThan(F.panels[2].viewport.y);
      const whole = (p: (typeof F.panels)[number]): Rect => ({ x: p.header.x, y: p.header.y, w: p.header.w, h: p.viewport.y + p.viewport.h - p.header.y });
      for (let i = 0; i < 5; i++) {
        const p = F.panels[i];
        expect(contains(F.app, whole(p))).toBe(true);
        expect(p.viewport.w).toBe(F.panels[0].viewport.w);
        expect(p.viewport.h).toBe(F.panels[0].viewport.h);
        expect(overlaps(whole(p), card)).toBe(false);
        expect(overlaps(p.viewport, card)).toBe(false);
        expect(p.chips.h).toBe(0);
        for (let j = i + 1; j < 5; j++) expect(overlaps(whole(p), whole(F.panels[j]))).toBe(false);
      }
      // 3 columns x 2 rows, row-major.
      expect(F.panels[3].viewport.x).toBe(F.panels[0].viewport.x);
      expect(F.panels[2].viewport.x).toBeGreaterThan(F.panels[1].viewport.x);
    });
  }
  it("layoutForPanels accepts 5", () => {
    expect(layoutForPanels(5, false).kind).toBe("grid5");
    expect(() => layoutForPanels(6, false)).toThrow(/2, 3, 4 or 5/);
  });
  it("4-up viewports gain the chips row's height", () => {
    const four = computeLayout(undefined, undefined, { panels: 4 });
    expect(four.panels[0].chips.h).toBe(0);
    expect(four.panels[0].viewport.h).toBeGreaterThan(370);
    expect(computeLayout().panels[0].chips.h).toBeGreaterThan(0);
  });
});

describe("splitPanelLabel", () => {
  it("splits provider, model name and effort", () => {
    expect(splitPanelLabel("OpenAI / GPT 6.2 Astra / thinking:xhigh")).toEqual({
      provider: "OpenAI",
      name: "GPT 6.2 Astra",
      effort: "xhigh",
    });
  });
  it("handles labels with no effort or no provider", () => {
    expect(splitPanelLabel("Anthropic / Opus 5.5")).toEqual({ provider: "Anthropic", name: "Opus 5.5", effort: null });
    expect(splitPanelLabel("Solo")).toEqual({ provider: null, name: "Solo", effort: null });
    expect(splitPanelLabel("Google / Gemini 4 Carbon / thinking:medium").effort).toBe("medium");
  });
});

describe("sanitizeToken", () => {
  it("turns slug slashes and unsafe chars into single dashes", () => {
    expect(sanitizeToken("opencode/gpt-5.6-terra")).toBe("opencode-gpt-5.6-terra");
    expect(sanitizeToken("sonnet-5/think-high")).toBe("sonnet-5-think-high");
    expect(sanitizeToken("a  b__c")).toBe("a-b__c");
  });
  it("trims leading/trailing dashes and lowercases", () => {
    expect(sanitizeToken("/Foo/")).toBe("foo");
  });
});

describe("clipFilename", () => {
  it("builds the branded, sanitized filename", () => {
    expect(clipFilename("cabin-pond", "sonnet-5", "opencode/gpt-5.6", "webm")).toBe(
      "blenderbench__cabin-pond__sonnet-5-vs-opencode-gpt-5.6.webm",
    );
    expect(clipFilename("camp-lantern", "glm-5.2", "grok-4", "gif")).toBe(
      "blenderbench__camp-lantern__glm-5.2-vs-grok-4.gif",
    );
  });
});

describe("taskIntersection", () => {
  const index = [
    { task: "cabin-pond", contestant: "a" },
    { task: "cabin-pond", contestant: "b" },
    { task: "camp-lantern", contestant: "a" },
    { task: "camp-lantern", contestant: "b" },
    { task: "solo-task", contestant: "a" },
    { task: "b-only", contestant: "b" },
  ];

  it("returns only tasks where both ran, sorted", () => {
    expect(taskIntersection(index, "a", "b")).toEqual(["cabin-pond", "camp-lantern"]);
  });
  it("is empty when there is no shared task", () => {
    expect(taskIntersection([{ task: "t", contestant: "a" }], "a", "b")).toEqual([]);
  });
  it("dedupes and returns a contestant's own tasks against itself", () => {
    expect(taskIntersection(index, "a", "a")).toEqual(["cabin-pond", "camp-lantern", "solo-task"]);
  });
});

describe("clipReproCommand", () => {
  // This exact string is parsed back in tools/clip-pipeline/manifest.test.mjs.
  // The dialog offers it to be copied and run — if the two drift, the copy button
  // hands out a command that errors.
  it("emits the flags the pipeline parses", () => {
    expect(clipReproCommand("robotic-arm", "opus-5/think-medium", "gpt-5.6-sol/think-medium", 1)).toBe(
      "npm run clips -- --task robotic-arm --a opus-5/think-medium --b gpt-5.6-sol/think-medium",
    );
  });

  it("includes a non-default zoom, and only then", () => {
    expect(clipReproCommand("abandoned-village", "a/x", "b/y", 1.5)).toBe(
      "npm run clips -- --task abandoned-village --a a/x --b b/y --zoom 1.5",
    );
    expect(clipReproCommand("t", "a/x", "b/y", 1)).not.toContain("--zoom");
  });
});
