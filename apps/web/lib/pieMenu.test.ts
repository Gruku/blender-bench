import { describe, it, expect } from "vitest";
import { pieSelection, PIE_ITEMS } from "./pieMenu";

describe("pieSelection", () => {
  it("returns null inside the deadzone (a release there changes nothing)", () => {
    expect(pieSelection(0, 0)).toBeNull();
    expect(pieSelection(6, 6)).toBeNull(); // ~8.5px < 18 deadzone
  });

  it("maps the four cardinal directions to shading modes (screen coords, y grows downward)", () => {
    expect(pieSelection(0, -60)).toBe("preview"); // up
    expect(pieSelection(60, 0)).toBe("scene"); // right
    expect(pieSelection(0, 60)).toBe("solid"); // down
    expect(pieSelection(-60, 0)).toBe("wire"); // left
  });

  it("maps the diagonals to the viewport controls", () => {
    expect(pieSelection(60, -60)).toBe("source");
    expect(pieSelection(60, 60)).toBe("ground");
    expect(pieSelection(-60, 60)).toBe("auto");
    expect(pieSelection(-60, -60)).toBe("gizmos");
  });

  it("buckets off-axis drags to the nearest octant", () => {
    expect(pieSelection(15, -70)).toBe("preview");
    expect(pieSelection(70, -15)).toBe("scene");
    expect(pieSelection(-70, 15)).toBe("wire");
    expect(pieSelection(-15, 70)).toBe("solid");
  });

  it("exposes all eight actions on distinct directions", () => {
    expect(PIE_ITEMS.map((i) => i.action).sort()).toEqual([
      "auto",
      "gizmos",
      "ground",
      "preview",
      "scene",
      "solid",
      "source",
      "wire",
    ]);
    expect(new Set(PIE_ITEMS.map((i) => i.dir)).size).toBe(8);
  });
});
