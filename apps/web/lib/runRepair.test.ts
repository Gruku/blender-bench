import { expect, it } from "vitest";
import { readRunRepair, repairedAssetUrl } from "./runRepair";
import { runArtifacts } from "./artifacts";
import { chipsForRun, type ClipRunInfo } from "./clipData";
import type { RunSummary } from "./runsData";
import { imageUrl } from "./imageUrl";

it("changes repaired asset cache keys without dropping preview query parameters", () => {
  const repair = { at: "2026-09-05T18:00Z", changes: ["repair"] };
  expect(repairedAssetUrl("/scene?source=preview", repair)).toBe("/scene?source=preview&repair=2026-09-05T18%3A00Z");
  expect(repairedAssetUrl("/hero.png", repair)).toContain("/hero.png?repair=");
  expect(repairedAssetUrl("/hero.png")).toBe("/hero.png");
  expect(repairedAssetUrl(null, repair)).toBeNull();
  expect(imageUrl(repairedAssetUrl("/api/renders/run/hero.png", repair)!, 960)).toContain("repair=2026-09-05T18%3A00Z&width=960");
});

it("requires explicit versioned repair provenance", () => {
  for (const value of [null, {}, { version: 1, at: "today", changes: [] }, { version: 2, at: "today", changes: ["repair"] }]) {
    expect(readRunRepair(value)).toBeUndefined();
  }
  expect(readRunRepair({ version: 1, at: "today", changes: [null, "Fog removed"] })).toEqual({ at: "today", changes: ["Fog removed"] });
});

it("retains repair provenance without adding presentation warnings", () => {
  const run = { id: "run", renderFiles: [], repair: { at: "today", changes: ["Fog removed"] } } as unknown as RunSummary;
  expect(runArtifacts(run)).not.toHaveProperty("warning");
  expect(run.repair?.changes).toEqual(["Fog removed"]);
  const info = { cost: null, rating: null, toolCalls: null, repaired: true } as ClipRunInfo;
  expect(chipsForRun(info)).toEqual(chipsForRun({ ...info, repaired: false }));
  expect(chipsForRun({ ...info, repaired: false })).toHaveLength(3);
});
