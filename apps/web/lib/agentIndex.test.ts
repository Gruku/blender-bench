// User intent: agents must get the same ranking people see, with provisional models never presented as ranked.
import { describe, expect, it } from "vitest";
import { leaderboardData, llmsText } from "./agentIndex";
import type { StandingRow } from "./standings";

const row = (contestant: string, rating: number | null, provisional: boolean): StandingRow => ({
  contestant, harness: "raw", runs: 3, doneRate: 1, completionRate: 1, completed: 3,
  avgCost: 1.5, avgCalls: 20, avgDurationS: 300, rating, votes: provisional ? 1 : 40, provisional,
});

describe("what agents read", () => {
  const rows = [row("anthropic/claude-opus-5.5", 1200, false), row("openai/gpt-6.2-astra", 900, true)];

  it("ranks only settled models in the JSON", () => {
    const data = leaderboardData(rows, 41);
    expect(data.models.map((m) => m.rank)).toEqual([1, null]);
    expect(data.decisiveVotes).toBe(41);
  });

  it("names the site, links the data and lists public tasks only", () => {
    const text = llmsText(rows, [{ id: "brig", title: "Brig at sunrise" }, { id: "cal", title: "Calibration", status: "calibration" }]);
    expect(text.startsWith("# BlenderBench AI")).toBe(true);
    expect(text).toContain("/leaderboard.json");
    expect(text).toContain("1. ");
    expect(text).not.toContain("2. ");
    expect(text).toContain("/tasks/brig)");
    expect(text).not.toContain("Calibration");
  });
});
