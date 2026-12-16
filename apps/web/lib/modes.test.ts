import { describe, expect, it } from "vitest";
import {
  MODE_LABELS,
  RUN_MODES,
  contestantModeKey,
  deriveMode,
  isRunMode,
  parseContestantModeKey,
} from "./modes";

describe("run modes", () => {
  it("enumerates full, oneshot, 3d with labels", () => {
    expect(RUN_MODES).toEqual(["full", "oneshot", "3d"]);
    expect(MODE_LABELS).toEqual({
      full: "Full",
      oneshot: "One-shot",
      "3d": "3D-only",
    });
  });

  it("guards known values", () => {
    expect(isRunMode("full")).toBe(true);
    expect(isRunMode("3d")).toBe(true);
    expect(isRunMode("turbo")).toBe(false);
    expect(isRunMode(3)).toBe(false);
  });

  it("prefers explicit mode then falls back on harness", () => {
    expect(deriveMode("3d", "raw")).toBe("3d");
    expect(deriveMode(undefined, "oneshot")).toBe("oneshot");
    expect(deriveMode(undefined, "raw")).toBe("full");
    expect(deriveMode("bogus", "oneshot")).toBe("oneshot");
    expect(deriveMode(null, null)).toBe("full");
  });

  it("round-trips a composite contestant-mode key", () => {
    const key = contestantModeKey("sonnet-5", "oneshot");
    expect(parseContestantModeKey(key)).toEqual({
      contestant: "sonnet-5",
      mode: "oneshot",
    });
  });
});
