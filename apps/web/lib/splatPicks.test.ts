// User intent: saved positions persist per run beside the picks, and bad cameras are refused.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addPick, addPosition, readPicks, readPositions, removePosition } from "./splatPicks";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const runs = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "picks-"));
  dirs.push(d);
  fs.mkdirSync(path.join(d, "r1", "splat_bench"), { recursive: true });
  return d;
};
const nav = { pos: [1, 2, 3], quat: [0, 0, 0, 1], dist: 5 };

describe("saved positions", () => {
  it("stores, lists and removes a position without touching the picks", () => {
    const d = runs();
    expect(addPick(d, "r1", { ranking: ["a"], shown: ["a", "b"], nav })).not.toBeNull();
    const p = addPosition(d, "r1", nav)!;
    expect(readPositions(d, "r1").map((x) => x.id)).toEqual([p.id]);
    expect(readPicks(d, "r1")).toHaveLength(1);
    expect(removePosition(d, "r1", p.id)).toBe(true);
    expect(readPositions(d, "r1")).toEqual([]);
    expect(removePosition(d, "r1", p.id)).toBe(false);
    expect(readPicks(d, "r1")).toHaveLength(1);
  });
  it("refuses a bad camera and an unsafe run name", () => {
    const d = runs();
    expect(addPosition(d, "r1", { pos: [1, 2], quat: [0, 0, 0, 1], dist: 5 })).toBeNull();
    expect(addPosition(d, "r1", null)).toBeNull();
    expect(addPosition(d, "../r1", nav)).toBeNull();
  });
});
