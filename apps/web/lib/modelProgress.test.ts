import { describe, expect, it } from "vitest";
import { firstRunDays, formatDay, rankShifts, runDay } from "./modelProgress";

describe("runDay / firstRunDays", () => {
  it("reads the id stamp, falling back to the start time", () => {
    expect(formatDay(runDay({ stamp: "20260905-164452", startedAt: null })!)).toBe("2026-09-05");
    expect(formatDay(runDay({ stamp: "", startedAt: "2026-07-14T10:00:00Z" })!)).toBe("2026-07-14");
    expect(runDay({ stamp: "", startedAt: null })).toBeNull();
  });

  it("keeps the earliest day per contestant", () => {
    const days = firstRunDays([
      { contestant: "a", stamp: "20261112-121218", startedAt: null },
      { contestant: "a", stamp: "20260905-164452", startedAt: null },
      { contestant: "b", stamp: "", startedAt: null },
    ]);
    expect(formatDay(days.get("a")!)).toBe("2026-09-05");
    expect(days.has("b")).toBe(false);
  });
});

describe("rankShifts", () => {
  it("ranks only contestants rated on both boards", () => {
    const shifts = rankShifts(
      [
        { contestant: "a", rating: 1600 },
        { contestant: "b", rating: 1500 },
        { contestant: "c", rating: 1400 },
        { contestant: "d", rating: null },
      ],
      [
        { contestant: "c", rating: 1580 },
        { contestant: "a", rating: 1500 },
        { contestant: "b", rating: 1420, provisional: true },
      ],
    );
    expect(shifts.map((s) => [s.contestant, s.sceneRank, s.animationRank, s.shift])).toEqual([
      ["a", 1, 2, -1],
      ["b", 2, 3, -1],
      ["c", 3, 1, 2],
    ]);
    expect(shifts.find((s) => s.contestant === "b")!.provisional).toBe(true);
  });

  it("is empty when the boards share nobody", () => {
    expect(rankShifts([{ contestant: "a", rating: 1500 }], [{ contestant: "z", rating: 1500 }])).toEqual([]);
  });
});
