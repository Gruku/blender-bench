// User intent: pin the "same position" rule and the RATE POSITIONS stepping, since the rating flow trusts both.
import { describe, expect, it } from "vitest";
import type { SplatPick } from "./splatPicks";
import { buildPositions, nextIndex, pickAt, positionAt, prevIndex, rankComplete, skipped, startIndex, viewFor, type SavedPosition } from "./splatPositions";

const nav = (x: number, yawDeg = 0, dist = 10) => {
  const h = (yawDeg * Math.PI) / 360;
  return { pos: [x, 0, 0] as [number, number, number], quat: [0, Math.sin(h), 0, Math.cos(h)] as [number, number, number, number], dist };
};
const pick = (view: string, shown: string[], ranking: string[], n: ReturnType<typeof nav> | null, at = "2026-11-29T10:00:00.000Z"): SplatPick => ({ id: view + at, at, view, ranking, shown, nav: n });
const saved = (id: string, n: ReturnType<typeof nav>): SavedPosition => ({ id, at: "", nav: n });

describe("buildPositions", () => {
  it("keeps distinct cameras in the order first saved", () => {
    const p = buildPositions([pick("0000000b", ["a", "b"], ["a"], nav(5)), pick("0000000a", ["a", "b"], ["a"], nav(0))], []);
    expect(p.map((x) => x.id)).toEqual(["0000000a", "0000000b"]);
  });
  it("merges cameras within 1% of the scene size and 3 degrees, keeps the first", () => {
    const p = buildPositions([pick("0000000a", ["a", "b"], ["a"], nav(0)), pick("0000000b", ["a", "b"], ["b"], nav(0.09, 2))], []);
    expect(p).toHaveLength(1);
    expect(p[0].views).toEqual(["0000000a", "0000000b"]);
    expect(p[0].nav.pos[0]).toBe(0);
  });
  it("folds hand-placed repeats together at the looser levels", () => {
    const picks = [pick("0000000a", ["a", "b"], ["a"], nav(0)), pick("0000000b", ["a", "b"], ["a"], nav(0.4, 8))];
    expect(buildPositions(picks, [])).toHaveLength(2);
    expect(buildPositions(picks, [], "near")).toHaveLength(1);
    expect(buildPositions([...picks, pick("0000000c", ["a", "b"], ["a"], nav(0.9, 14))], [], "near")).toHaveLength(2);
    expect(buildPositions([...picks, pick("0000000c", ["a", "b"], ["a"], nav(0.9, 14))], [], "wide")).toHaveLength(1);
  });
  it("keeps cameras that differ in place or in angle", () => {
    expect(buildPositions([pick("0000000a", ["a", "b"], ["a"], nav(0)), pick("0000000b", ["a", "b"], ["a"], nav(0.2))], [])).toHaveLength(2);
    expect(buildPositions([pick("0000000a", ["a", "b"], ["a"], nav(0)), pick("0000000b", ["a", "b"], ["a"], nav(0, 5))], [])).toHaveLength(2);
  });
  it("treats a view with several rankings as one position and skips picks with no camera", () => {
    const p = buildPositions([pick("0000000a", ["a", "b"], ["a"], nav(0)), pick("0000000a", ["a", "b", "c"], ["c"], nav(0)), pick("0000000c", ["a", "b"], ["a"], null)], []);
    expect(p).toHaveLength(1);
    expect(p[0].views).toEqual(["0000000a"]);
  });
  it("merges a saved position into the ranked view at the same place and orders saved ones by time", () => {
    const p = buildPositions([pick("0000000b", ["a", "b"], ["a"], nav(5))], [saved("0000000c", nav(5.01)), saved("0000000a", nav(-5))]);
    expect(p.map((x) => x.id)).toEqual(["0000000a", "0000000b"]);
    expect(p[1].saved).toEqual(["0000000c"]);
    expect(p[1].views).toEqual(["0000000b"]);
  });
  it("finds the position a camera sits on", () => {
    const p = buildPositions([pick("0000000a", ["a", "b"], ["a"], nav(0)), pick("0000000b", ["a", "b"], ["a"], nav(5))], []);
    expect(positionAt(p, nav(5.02, 1))).toBe(1);
    expect(positionAt(p, nav(2.5))).toBe(-1);
  });
});

describe("rankings at a position", () => {
  const picks = [
    pick("0000000a", ["a", "b"], ["a"], nav(0), "2026-11-29T10:00:00.000Z"),
    pick("0000000b", ["b", "a"], ["b"], nav(0.05), "2026-11-29T11:00:00.000Z"),
    pick("0000000a", ["a", "b", "c"], ["c"], nav(0), "2026-11-29T12:00:00.000Z"),
  ];
  const [pos] = buildPositions(picks, []);
  it("finds the latest ranking of exactly the shown set, in any order", () => {
    expect(pickAt(pos, picks, ["a", "b"])?.ranking).toEqual(["b"]);
    expect(pickAt(pos, picks, ["c", "b", "a"])?.ranking).toEqual(["c"]);
    expect(pickAt(pos, picks, ["a", "c"])).toBeUndefined();
  });
  it("opens the view that holds the ranking, else the first view", () => {
    expect(viewFor(pos, picks, ["a", "b"])).toBe("0000000b");
    expect(viewFor(pos, picks, ["a", "c"])).toBe("0000000a");
  });
});

describe("rate stepping", () => {
  it("starts at the first unranked position, or the top when all are ranked", () => {
    expect(startIndex([true, true, false, true])).toBe(2);
    expect(startIndex([true, true])).toBe(0);
    expect(startIndex([])).toBe(0);
  });
  it("moves on to done and back, never out of range", () => {
    expect(nextIndex(0, 3)).toBe(1);
    expect(nextIndex(2, 3)).toBe(3);
    expect(nextIndex(3, 3)).toBe(3);
    expect(prevIndex(2, 3)).toBe(1);
    expect(prevIndex(3, 3)).toBe(2);
    expect(prevIndex(0, 3)).toBe(0);
  });
  it("calls a ranking complete when only one variant is left", () => {
    expect(rankComplete(4, 2)).toBe(false);
    expect(rankComplete(4, 3)).toBe(true);
    expect(rankComplete(4, 4)).toBe(true);
    expect(rankComplete(2, 1)).toBe(true);
    expect(rankComplete(2, 0)).toBe(false);
    expect(rankComplete(1, 1)).toBe(false);
  });
  it("lists skipped positions 1-based", () => {
    expect(skipped([true, false, true, false])).toEqual([2, 4]);
  });
});
