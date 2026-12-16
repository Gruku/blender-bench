import { describe, expect, it } from "vitest";
import { groupByModel, modelFullName, modelHref, modelKey, variantLabel } from "./modelPage";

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
});
