import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import SystemPromptPanel, { provenanceChips, type SystemPromptProvenance } from "./SystemPromptPanel";

const FULL: SystemPromptProvenance = {
  systemPromptId: "blender-bench",
  systemPromptVersion: "v6",
  harnessPromptVersion: "raw-v1",
  categorySystemPromptId: "animation",
  categorySystemPromptVersion: "v2",
};

/** The common shape: a task with no category overlay. */
const NO_CATEGORY: SystemPromptProvenance = {
  ...FULL,
  categorySystemPromptId: null,
  categorySystemPromptVersion: null,
};

/** A run predating the provenance fields entirely. */
const EMPTY: SystemPromptProvenance = {
  systemPromptId: null,
  systemPromptVersion: null,
  harnessPromptVersion: null,
  categorySystemPromptId: null,
  categorySystemPromptVersion: null,
};

describe("provenanceChips", () => {
  it("pairs each id with its version", () => {
    expect(provenanceChips(FULL)).toEqual([
      { label: "PROMPT", value: "blender-bench v6" },
      { label: "HARNESS", value: "raw-v1" },
      { label: "CATEGORY", value: "animation v2" },
    ]);
  });

  it("omits the category chip entirely when the overlay is absent", () => {
    const labels = provenanceChips(NO_CATEGORY).map((c) => c.label);
    expect(labels).toEqual(["PROMPT", "HARNESS"]);
  });

  it("yields no chips when nothing is known", () => {
    expect(provenanceChips(EMPTY)).toEqual([]);
  });

  it("still reports a half-known pair rather than dropping it", () => {
    const chips = provenanceChips({ ...EMPTY, systemPromptId: "blender-bench" });
    expect(chips).toEqual([{ label: "PROMPT", value: "blender-bench" }]);
  });
});

describe("SystemPromptPanel", () => {
  it("shows the exact prompt text and the chips when the transcript is present", () => {
    const text = "You are operating Blender through the provided tools.";
    const html = renderToStaticMarkup(
      <SystemPromptPanel state="present" text={text} provenance={FULL} />,
    );
    expect(html).toContain(text);
    expect(html).toContain("blender-bench v6");
    expect(html).toContain("raw-v1");
    expect(html).toContain("animation v2");
    // Collapsed by default: the disclosure must not be pre-opened.
    expect(html).toContain("<details");
    expect(html).not.toContain("<details open");
    expect(html).toContain(`${text.length} chars`);
  });

  it("keeps the chips and explains itself when the transcript was withheld", () => {
    const html = renderToStaticMarkup(
      <SystemPromptPanel state="withheld" text={null} provenance={NO_CATEGORY} />,
    );
    // The whole point of sourcing chips from metrics.json: a run whose
    // transcript is gone still says which prompt version it ran.
    expect(html).toContain("blender-bench v6");
    expect(html).toContain("raw-v1");
    expect(html).toContain("WITHHELD");
    expect(html).toContain("security scan");
    // Not an error, and no empty prompt block pretending to be one.
    expect(html.toLowerCase()).not.toContain("error");
    expect(html).not.toContain("<pre");
  });

  it("stays quiet when the run simply never recorded a prompt", () => {
    const html = renderToStaticMarkup(
      <SystemPromptPanel state="absent" text={null} provenance={NO_CATEGORY} />,
    );
    expect(html).toContain("blender-bench v6");
    expect(html).toContain("No system prompt text was recorded");
    expect(html).not.toContain("WITHHELD");
    expect(html.toLowerCase()).not.toContain("error");
  });

  it("never renders the string 'null' in any state", () => {
    for (const state of ["present", "withheld", "absent"] as const) {
      const html = renderToStaticMarkup(
        <SystemPromptPanel state={state} text={state === "present" ? "x" : null} provenance={NO_CATEGORY} />,
      );
      expect(html).not.toContain("null");
    }
  });

  it("renders the section with no chips at all rather than empty chip shells", () => {
    const html = renderToStaticMarkup(
      <SystemPromptPanel state="absent" text={null} provenance={EMPTY} />,
    );
    expect(html).toContain("SYSTEM PROMPT");
    expect(html).not.toContain("ng-sys-chips");
  });
});
