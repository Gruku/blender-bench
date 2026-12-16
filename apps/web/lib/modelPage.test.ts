import { describe, expect, it } from "vitest";
import { buildModelSummaries, groupByModel, modelFullName, modelHref, modelKey, variantLabel } from "./modelPage";

describe("modelPage", () => {
  it("keys a contestant by its model across harnesses, thinking levels and legacy slugs", () => {
    expect(modelKey("sonnet-5")).toBe("sonnet-5");
    expect(modelKey("sonnet-5/think-high")).toBe("sonnet-5");
    expect(modelKey("sonnet-5/raw")).toBe("sonnet-5");
    expect(modelKey("claude-sonnet-5__raw")).toBe("sonnet-5");
    expect(modelKey("opencode/gpt-5.6-terra/think-high")).toBe("gpt-5.6-terra");
  });

  it("links to the model page", () => {
    expect(modelHref("opencode/gpt-5.6-terra")).toBe("/models/gpt-5.6-terra");
  });

  it("names the model and the variant", () => {
    expect(modelFullName("sonnet-5")).toBe("Anthropic Sonnet 5");
    expect(modelFullName("mystery-1")).toBe("Mystery 1");
    expect(variantLabel("sonnet-5")).toBe("Direct API");
    expect(variantLabel("opencode/glm-5.2/think-low")).toBe("OpenCode · thinking: low");
  });

  it("groups runs of one model together", () => {
    const groups = groupByModel([
      { contestant: "sonnet-5", id: 1 },
      { contestant: "glm-5.2", id: 2 },
      { contestant: "sonnet-5/think-high", id: 3 },
    ]);
    expect([...groups.keys()]).toEqual(["sonnet-5", "glm-5.2"]);
    expect(groups.get("sonnet-5")!.map((r) => r.id)).toEqual([1, 3]);
  });

  it("summarizes models in leaderboard order with the most-voted render as cover", () => {
    const run = (id: string, contestant: string, o: Partial<{ status: string; heroBlank: boolean; renderFiles: string[]; stamp: string; costUsd: number | null }> = {}) => ({
      id, contestant, task: "t-" + id, status: "ok", stamp: "20261201", doneDeclared: true, costUsd: 1, durationS: 60, heroBlank: false, renderFiles: ["hero.png"], ...o,
    });
    const runs = [
      run("a1", "glm-5.2", { costUsd: 3 }),
      run("b1", "sonnet-5"),
      run("b2", "sonnet-5/think-low", { status: "model_error", renderFiles: [] }),
      run("b3", "sonnet-5", { heroBlank: true }),
      run("b4", "sonnet-5", { stamp: "20261205" }),
      run("c1", "haiku-5.5", { renderFiles: [] }),
    ];
    const ladder = {
      rank: (c: string) => ({ "sonnet-5": 2, "glm-5.2": 1 } as Record<string, number>)[c] ?? null,
      rating: (c: string) => (c === "haiku-5.5" ? { value: 1400, provisional: true } : null),
    };
    const wins = (id: string) => (id === "b1" ? 5 : 0);
    const s = buildModelSummaries(runs, ladder, wins);
    expect(s.map((m) => m.model)).toEqual(["glm-5.2", "sonnet-5", "haiku-5.5"]);
    const sonnet = s[1];
    expect(sonnet).toMatchObject({ setups: 2, runs: 4, ok: 3, rank: 2 });
    expect(sonnet.cover!.id).toBe("b1");
    expect(s[2].cover).toBeNull();
    expect(s[2].rating).toEqual({ value: 1400, provisional: true });
    expect(s[0].avgCost).toBe(3);
  });
});
