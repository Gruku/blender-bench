import { describe, it, expect } from "vitest";
import {
  normalizeSlug,
  parseContestant,
  labForModel,
  providerForContestant,
  providerColor,
  UNKNOWN_PROVIDER_COLOR,
  prettyModel,
  prettyHarness,
  contestantSegments,
  contestantLabel,
} from "./contestantLabel";

describe("normalizeSlug", () => {
  const cases: [string, string][] = [
    ["sonnet-5/raw", "sonnet-5"],
    ["sonnet-5", "sonnet-5"],
    ["sonnet-5/raw/think-high", "sonnet-5/think-high"],
    ["sonnet-5/think-high", "sonnet-5/think-high"],
    // oneshot is a run mode now, not contestant identity.
    ["sonnet-5/oneshot", "sonnet-5"],
    ["oneshot/sonnet-5", "sonnet-5"],
    ["sonnet-5/oneshot/think-low", "sonnet-5/think-low"],
    ["claude-sonnet-5/oneshot", "sonnet-5"],
    ["gpt-5.6-terra/opencode", "opencode/gpt-5.6-terra"],
    ["opencode/gpt-5.6-terra", "opencode/gpt-5.6-terra"],
    ["gpt-5.6-terra/opencode/think-high", "opencode/gpt-5.6-terra/think-high"],
    ["claude-opus-4.8/claude-code", "claude-code/opus-4.8"],
    // Redundant `claude-` vendor prefix collapses for recognized families.
    ["claude-sonnet-5", "sonnet-5"],
    ["claude-sonnet-5/raw", "sonnet-5"],
    ["anthropic/claude-sonnet-5", "sonnet-5"],
    // Malformed run-artifact slug: provider namespace + `__`-glued harness. An
    // unrecognized family (fable) keeps its `claude-` prefix.
    ["anthropic/claude-fable-5__manual-e2e", "manual-e2e/claude-fable-5"],
    ["claude-fable-5/manual-e2e", "manual-e2e/claude-fable-5"],
  ];
  it.each(cases)("normalizes %s → %s (idempotent)", (input, expected) => {
    expect(normalizeSlug(input)).toBe(expected);
    expect(normalizeSlug(expected)).toBe(expected);
  });
});

describe("parseContestant", () => {
  it("splits a raw contestant", () => {
    expect(parseContestant("sonnet-5")).toEqual({ harness: "raw", model: "sonnet-5", thinking: null });
  });
  it("splits a legacy raw + reasoning slug", () => {
    expect(parseContestant("sonnet-5/raw/think-low")).toEqual({
      harness: "raw",
      model: "sonnet-5",
      thinking: "low",
    });
  });
  it("splits a non-raw harness slug", () => {
    expect(parseContestant("opencode/gpt-5.6-terra")).toEqual({
      harness: "opencode",
      model: "gpt-5.6-terra",
      thinking: null,
    });
  });
});

describe("labForModel", () => {
  it("maps known families", () => {
    expect(labForModel("claude-sonnet-5")).toBe("Anthropic");
    expect(labForModel("sonnet-5")).toBe("Anthropic"); // bare model name (no OpenRouter id on web)
    expect(labForModel("gpt-5.6-terra")).toBe("OpenAI");
    expect(labForModel("glm-5.2")).toBe("Z.AI");
    expect(labForModel("gemini-3")).toBe("Google");
    expect(labForModel("gemma-4-31b-it")).toBe("Google");
    expect(labForModel("grok-5")).toBe("xAI");
  });
  it("returns null for unknown families", () => {
    expect(labForModel("some-blind-model")).toBeNull();
  });
});

describe("provider visualization", () => {
  it("derives the provider from canonical and harness-prefixed contestant slugs", () => {
    expect(providerForContestant("sonnet-5/think-high")).toBe("Anthropic");
    expect(providerForContestant("opencode/gpt-5.6-terra")).toBe("OpenAI");
    expect(providerForContestant("gemini-3.5-flash/think-medium")).toBe("Google");
  });

  it("assigns distinct stable colors and a neutral unknown fallback", () => {
    expect(providerColor("Anthropic")).toBe("#d97757");
    expect(providerColor("OpenAI")).toBe("#10a37f");
    expect(providerColor("Anthropic")).not.toBe(providerColor("OpenAI"));
    expect(providerColor(null)).toBe(UNKNOWN_PROVIDER_COLOR);
    expect(providerColor("Unlisted Lab")).toBe(UNKNOWN_PROVIDER_COLOR);
  });
});

describe("prettyModel", () => {
  it("uppercases initialisms and keeps version numbers", () => {
    expect(prettyModel("gpt-5.6-terra")).toBe("GPT 5.6 Terra");
    expect(prettyModel("claude-sonnet-5")).toBe("Claude Sonnet 5");
    expect(prettyModel("glm-5.2")).toBe("GLM 5.2");
    expect(prettyModel("claude-opus-4.8")).toBe("Claude Opus 4.8");
  });
});

describe("prettyHarness", () => {
  it("maps known harnesses and title-cases unknowns", () => {
    expect(prettyHarness("opencode")).toBe("OpenCode");
    expect(prettyHarness("claude-code")).toBe("Claude Code");
    expect(prettyHarness("mytool")).toBe("Mytool");
    expect(prettyHarness("manual-e2e")).toBe("Manual E2E");
  });
});

describe("contestantSegments / contestantLabel", () => {
  it("raw → Lab / Model, no harness segment", () => {
    expect(contestantSegments("sonnet-5")).toEqual(["Anthropic", "Sonnet 5"]);
    expect(contestantLabel("sonnet-5")).toBe("Anthropic / Sonnet 5");
  });
  it("raw + reasoning appends a thinking segment", () => {
    expect(contestantLabel("sonnet-5/think-high")).toBe("Anthropic / Sonnet 5 / thinking:high");
  });
  it("non-raw harness leads the label", () => {
    expect(contestantLabel("opencode/gpt-5.6-terra")).toBe("OpenCode / OpenAI / GPT 5.6 Terra");
  });
  it("full stack: harness + lab + model + thinking", () => {
    expect(contestantLabel("opencode/gpt-5.6-terra/think-high")).toBe(
      "OpenCode / OpenAI / GPT 5.6 Terra / thinking:high",
    );
  });
  it("normalizes legacy slugs before labeling", () => {
    expect(contestantLabel("gpt-5.6-luna/raw")).toBe("OpenAI / GPT 5.6 Luna");
    expect(contestantLabel("claude-opus-4.8/claude-code")).toBe("Claude Code / Anthropic / Opus 4.8");
  });
  it("omits the lab segment for an unknown family", () => {
    expect(contestantLabel("blind-model")).toBe("Blind Model");
  });
  it("labels a malformed manual-e2e run slug sensibly", () => {
    expect(contestantLabel("anthropic/claude-fable-5__manual-e2e")).toBe(
      "Manual E2E / Anthropic / Claude Fable 5",
    );
  });
  it("collapses a classic-id claude-sonnet-5 onto the bare sonnet-5 identity", () => {
    expect(contestantLabel("claude-sonnet-5")).toBe("Anthropic / Sonnet 5");
    expect(contestantLabel("claude-sonnet-5")).toBe(contestantLabel("sonnet-5"));
  });
});
