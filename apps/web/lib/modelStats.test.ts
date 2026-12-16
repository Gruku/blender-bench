import { describe, it, expect } from "vitest";
import {
  buildModelPoints,
  makeScale,
  niceDomain,
  ratingDomain,
  axisTicks,
  ratingBarWidths,
  metricDef,
} from "./modelStats";
import type { StandingRow } from "./standings";

function row(over: Partial<StandingRow>): StandingRow {
  return {
    contestant: "sonnet-5",
    harness: "raw",
    runs: 2,
    doneRate: 1,
    avgCost: 0.5,
    avgCalls: 20,
    avgDurationS: 100,
    rating: 1000,
    votes: 4,
    ...over,
  };
}

describe("buildModelPoints", () => {
  it("carries the standings means + rating through and labels the slug", () => {
    const pts = buildModelPoints([
      row({ contestant: "sonnet-5", avgCost: 0.5, avgDurationS: 100, avgCalls: 20, rating: 1100 }),
      row({ contestant: "glm-5.2", avgCost: 0.09, avgDurationS: 300, avgCalls: 16, rating: null }),
    ]);
    expect(pts[0]).toMatchObject({ slug: "sonnet-5", avgCost: 0.5, avgCalls: 20, rating: 1100 });
    expect(pts[0].label).toContain("Sonnet 5");
    expect(pts[1].rating).toBeNull();
    expect(pts[1].label).toContain("GLM 5.2");
  });
});

describe("makeScale", () => {
  it("maps a linear domain onto a pixel range", () => {
    const s = makeScale([0, 100], [0, 200]);
    expect(s(0)).toBe(0);
    expect(s(50)).toBe(100);
    expect(s(100)).toBe(200);
  });

  it("maps a log domain by order of magnitude", () => {
    const s = makeScale([1, 100], [0, 200], true);
    expect(s(1)).toBeCloseTo(0);
    expect(s(10)).toBeCloseTo(100); // one decade = half the range
    expect(s(100)).toBeCloseTo(200);
  });

  it("never divides by zero on a degenerate domain", () => {
    const s = makeScale([5, 5], [0, 100]);
    expect(Number.isFinite(s(5))).toBe(true);
  });
});

describe("niceDomain", () => {
  it("pads a linear range on both sides", () => {
    const [lo, hi] = niceDomain([10, 20], false, 0.1);
    expect(lo).toBeCloseTo(9);
    expect(hi).toBeCloseTo(21);
  });

  it("keeps a log floor strictly positive and drops non-positive values", () => {
    const [lo, hi] = niceDomain([0.03, 2.5, 0], true);
    expect(lo).toBeGreaterThan(0);
    expect(lo).toBeLessThan(0.03);
    expect(hi).toBeGreaterThan(2.5);
  });

  it("does not pad a non-negative linear axis below zero", () => {
    const [lo] = niceDomain([1, 50], false, 0.1);
    expect(lo).toBe(0);
  });

  it("splits a single value so the domain is non-empty", () => {
    const [lo, hi] = niceDomain([42]);
    expect(hi).toBeGreaterThan(lo);
  });
});

describe("ratingDomain", () => {
  it("pads around the rating spread", () => {
    const [lo, hi] = ratingDomain([980, 1080]);
    expect(lo).toBeLessThan(980);
    expect(hi).toBeGreaterThan(1080);
  });
  it("gives a band around a single rating", () => {
    const [lo, hi] = ratingDomain([1000]);
    expect(lo).toBeLessThan(1000);
    expect(hi).toBeGreaterThan(1000);
  });
});

describe("axisTicks", () => {
  it("returns inclusive linear ticks", () => {
    const t = axisTicks([0, 100], 4);
    expect(t).toEqual([0, 25, 50, 75, 100]);
  });
  it("returns geometric ticks on a log axis", () => {
    const t = axisTicks([1, 100], 2, true);
    expect(t[0]).toBeCloseTo(1);
    expect(t[1]).toBeCloseTo(10);
    expect(t[2]).toBeCloseTo(100);
  });
});

describe("ratingBarWidths", () => {
  it("fills the top rating and floors the bottom ranked row", () => {
    const w = ratingBarWidths(
      [
        { contestant: "a", rating: 1100 },
        { contestant: "b", rating: 1000 },
        { contestant: "c", rating: null },
      ],
      12,
    );
    expect(w.get("a")).toBe(100);
    expect(w.get("b")).toBe(12); // lowest ranked = floor, not zero
    expect(w.get("c")).toBe(0); // unranked
  });

  it("fills a lone ranked row", () => {
    const w = ratingBarWidths([{ contestant: "a", rating: 1000 }]);
    expect(w.get("a")).toBe(100);
  });

  it("interpolates a middle rating between floor and full", () => {
    const w = ratingBarWidths(
      [
        { contestant: "a", rating: 1200 },
        { contestant: "b", rating: 1100 },
        { contestant: "c", rating: 1000 },
      ],
      10,
    );
    expect(w.get("b")).toBeCloseTo(55); // midpoint of 10..100
  });
});

describe("metricDef", () => {
  it("marks cost as the log-scaled metric and time/calls linear", () => {
    expect(metricDef("cost").log).toBe(true);
    expect(metricDef("time").log).toBe(false);
    expect(metricDef("calls").log).toBe(false);
  });
});
