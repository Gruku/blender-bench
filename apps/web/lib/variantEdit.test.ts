// User intent: pin the pure helpers behind Task Studio's animate-variant editing: hint/frames normalisation and in-place frontmatter edits.
import { describe, expect, it } from "vitest";
import { animateHeaderUpdates, normalizeHint, parseFramesInput, replaceTemplateBody, setHeaderKeys, variantBriefChanged } from "./variantEdit";

describe("normalizeHint / parseFramesInput", () => {
  it("makes one safe line", () => {
    expect(normalizeHint('  the "lid"\n opens \\ slowly ')).toBe("the 'lid' opens / slowly");
    expect(normalizeHint("x".repeat(500))).toHaveLength(200);
    expect(normalizeHint(undefined)).toBe("");
  });
  it("accepts a whole number or empty, rejects the rest", () => {
    expect(parseFramesInput("")).toEqual({ value: null });
    expect(parseFramesInput("96")).toEqual({ value: 96 });
    for (const bad of ["0", "-3", "1.5", "abc", 5000]) expect(parseFramesInput(bad)).toHaveProperty("error");
  });
  it("only touches the keys it was given", () => {
    expect(animateHeaderUpdates({})).toEqual({ updates: {} });
    expect(animateHeaderUpdates({ hint: "", enabled: true })).toEqual({ updates: { animate_hint: null, animate: null } });
    expect(animateHeaderUpdates({ hint: "waves", frames: 48, enabled: false })).toEqual({ updates: { animate_hint: '"waves"', animate_frames: "48", animate: "false" } });
  });
});

describe("setHeaderKeys", () => {
  const fenced = "---\r\nid: a\r\nanimate_hint: \"old\"\r\ncapture: stills\r\n---\r\nbody text\r\n";
  it("replaces, adds and removes single lines, keeping line endings and the body byte for byte", () => {
    const out = setHeaderKeys(fenced, { animate_hint: null, animate_prompt_version: "v2", capture: "video" });
    expect(out).toBe("---\r\nid: a\r\ncapture: video\r\nanimate_prompt_version: v2\r\n---\r\nbody text\r\n");
  });
  it("works without an opening fence, and a body line that looks like a key is left alone", () => {
    const raw = "id: a\ncapture: stills\n---\ncapture: not a header\n";
    expect(setHeaderKeys(raw, { capture: "video" })).toBe("id: a\ncapture: video\n---\ncapture: not a header\n");
  });
});

describe("replaceTemplateBody / variantBriefChanged", () => {
  it("keeps the frontmatter exactly", () => {
    expect(replaceTemplateBody("---\nkind: animate\n---\nold\n", " new body\n\n")).toBe("---\nkind: animate\n---\nnew body\n");
  });
  it("ignores whitespace, and a missing variant on either side", () => {
    expect(variantBriefChanged("a  b\n\nc", "a b c")).toBe(false);
    expect(variantBriefChanged("a b", "a bc")).toBe(true);
    expect(variantBriefChanged(null, "a")).toBe(false);
    expect(variantBriefChanged("a", null)).toBe(false);
  });
});
