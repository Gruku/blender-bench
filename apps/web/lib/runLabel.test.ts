import { describe, it, expect } from "vitest";
import { formatStampDate, runLabel, runShortLabel } from "./runLabel";

describe("formatStampDate", () => {
  it("formats a full stamp as an ISO date", () => {
    expect(formatStampDate("20260713-204152")).toBe("2026-07-13");
  });
  it("leaves an unrecognized stamp untouched", () => {
    expect(formatStampDate("nope")).toBe("nope");
  });
});

describe("runLabel", () => {
  const run = { task: "cabin-pond", contestant: "openai/gpt-5.6-luna", round: 1, stamp: "20260713-204152" };
  it("joins title, contestant label, round, and date", () => {
    expect(runLabel(run, "Cabin by a Pond")).toBe(
      "Cabin by a Pond · OpenAI / GPT 5.6 Luna · r1 · 2026-07-13",
    );
  });
  it("falls back to the task id when no title is given", () => {
    expect(runLabel(run)).toBe("cabin-pond · OpenAI / GPT 5.6 Luna · r1 · 2026-07-13");
  });
});

describe("runShortLabel", () => {
  it("shows only round and date", () => {
    expect(runShortLabel({ round: 2, stamp: "20260713-204152" })).toBe("r2 · 2026-07-13");
  });
});
import { retiredRunPath } from "@/lib/runLabel";

describe("retiredRunPath", () => {
  const hasTask = (task: string) => task === "cg-still-life";

  it("sends the address of an unpublished run to its task page", () => {
    expect(retiredRunPath("cg-still-life__gemini-3.5-flash-think-medium__r1__20260719-184747", hasTask)).toBe("/tasks/cg-still-life");
  });

  it("leaves unknown tasks and addresses that are not run ids as missing pages", () => {
    expect(retiredRunPath("gone-task__sonnet-5__r1__20260719-184747", hasTask)).toBeNull();
    expect(retiredRunPath("cg-still-life", hasTask)).toBeNull();
    expect(retiredRunPath("cg-still-life__anything", hasTask)).toBeNull();
  });
});
