// Verifies the prompt-version notice logic: word diff, per-side version/body resolution
// (equal, different, missing, unknown body), and the diff chain across versions.
import { describe, it, expect } from "vitest";
import {
  wordDiff,
  buildPromptVersionNotice,
  promptChanges,
  promptTextFor,
  type PromptBody,
} from "./promptVersions";

const v1: PromptBody = { version: "v1", prompt: "A single goldfish.", prompt3d: "A goldfish, 3d." };
const v2: PromptBody = { version: "v2", prompt: "A goldfish wearing a tiny gold crown, swimming in its aquarium." };

describe("wordDiff", () => {
  it("is all 'same' for identical text", () => {
    expect(wordDiff("a b c", "a b c")).toEqual([{ kind: "same", text: "a b c" }]);
  });
  it("marks inserted words as add and removed words as del", () => {
    const d = wordDiff("A goldfish swimming.", "A goldfish wearing a crown swimming.");
    expect(d.filter((s) => s.kind === "add").map((s) => s.text.trim())).toEqual(["wearing a crown"]);
    expect(d.some((s) => s.kind === "del")).toBe(false);
    const r = wordDiff("one two three", "one three");
    expect(r.filter((s) => s.kind === "del").map((s) => s.text.trim())).toEqual(["two"]);
  });
  it("reconstructs both sides from the segments", () => {
    const from = "A single goldfish as the hero of the shot.\n\nThe floor is a shape.";
    const to = "A goldfish wearing a crown.\n\nThe floor is a shape any child would name.";
    const d = wordDiff(from, to);
    const norm = (s: string) => s.split(/\s+/).filter(Boolean).join(" ");
    expect(norm(d.filter((s) => s.kind !== "add").map((s) => s.text).join(""))).toBe(norm(from));
    expect(norm(d.filter((s) => s.kind !== "del").map((s) => s.text).join(""))).toBe(norm(to));
  });
  it("handles empty sides", () => {
    expect(wordDiff("", "x y")).toEqual([{ kind: "add", text: "x y" }]);
    expect(wordDiff("x y", "")).toEqual([{ kind: "del", text: "x y" }]);
    expect(wordDiff("", "")).toEqual([]);
  });
});

describe("promptTextFor", () => {
  it("uses the 3d variant only for 3d runs that have one", () => {
    expect(promptTextFor(v1, "3d")).toBe("A goldfish, 3d.");
    expect(promptTextFor(v1, "full")).toBe("A single goldfish.");
    expect(promptTextFor(v2, "3d")).toBe(v2.prompt);
    expect(promptTextFor(undefined, "full")).toBeNull();
  });
});

describe("buildPromptVersionNotice", () => {
  const side = (label: string, recorded: string | null, mode: "full" | "3d" = "full") => ({ label, recorded, mode });

  it("returns null when both runs used the same version", () => {
    expect(buildPromptVersionNotice([side("A", "v2"), side("B", "v2")], [v1, v2])).toBeNull();
  });
  it("reports each side's version and own body when versions differ", () => {
    const n = buildPromptVersionNotice([side("Slot A", "v2"), side("Slot B", "v1")], [v2, v1])!;
    expect(n.sides).toEqual([
      { label: "Slot A", version: "v2", text: v2.prompt },
      { label: "Slot B", version: "v1", text: v1.prompt },
    ]);
  });
  it("flags a side whose version was never recorded as unknown, without guessing", () => {
    const n = buildPromptVersionNotice([side("A", null), side("B", "v2")], [v1, v2])!;
    expect(n.sides[0]).toEqual({ label: "A", version: null, text: null });
  });
  it("stays quiet about unknown versions when the task only ever had one version", () => {
    expect(buildPromptVersionNotice([side("A", null), side("B", "v1")], [v1])).toBeNull();
  });
  it("keeps the notice with a null body when the recorded version has no stored text", () => {
    const n = buildPromptVersionNotice([side("A", "v1"), side("B", "v7")], [v1, v2])!;
    expect(n.sides[1]).toEqual({ label: "B", version: "v7", text: null });
    expect(promptChanges(n)[0].diff).toBeNull();
  });
});

describe("promptChanges", () => {
  it("diffs oldest to newest regardless of side order", () => {
    const n = buildPromptVersionNotice(
      [{ label: "A", recorded: "v2", mode: "full" }, { label: "B", recorded: "v1", mode: "full" }],
      [v1, v2],
    )!;
    const [c] = promptChanges(n);
    expect([c.from.version, c.to.version]).toEqual(["v1", "v2"]);
    const added = c.diff!.filter((s) => s.kind === "add").map((s) => s.text).join("");
    expect(added).toContain("crown");
    expect(added).toContain("aquarium");
  });
  it("chains consecutive versions when three are in play", () => {
    const v3: PromptBody = { version: "v3", prompt: "A goldfish with a crown." };
    const n = buildPromptVersionNotice(
      ["v3", "v1", "v2"].map((r, i) => ({ label: String(i), recorded: r, mode: "full" as const })),
      [v1, v2, v3],
    )!;
    expect(promptChanges(n).map((c) => `${c.from.version}>${c.to.version}`)).toEqual(["v1>v2", "v2>v3"]);
  });
});

describe("one-mode bodies", () => {
  it("uses the 3d variant only when every side is 3d, else the base prompt for all", () => {
    const sides3d = buildPromptVersionNotice(
      [{ label: "A", recorded: "v1", mode: "3d" }, { label: "B", recorded: "v2", mode: "3d" }],
      [v1, v2],
    )!;
    expect(sides3d.sides[0].text).toBe("A goldfish, 3d.");
    const mixed = buildPromptVersionNotice(
      [{ label: "A", recorded: "v1", mode: "3d" }, { label: "B", recorded: "v2", mode: "full" }],
      [v1, v2],
    )!;
    expect(mixed.sides[0].text).toBe("A single goldfish.");
  });
});

describe("judgement", () => {
  const side = (label: string, recorded: string | null) => ({ label, recorded, mode: "full" as const });
  it("is breaking when the known sides sit in different epochs", () => {
    expect(buildPromptVersionNotice([side("A", "v1"), side("B", "v2")], [v1, v2], ["v2"])!.judgement).toBe("breaking");
  });
  it("is compatible when the versions differ inside one epoch, or when no list exists", () => {
    const v3: PromptBody = { version: "v3", prompt: "A goldfish." };
    expect(buildPromptVersionNotice([side("A", "v2"), side("B", "v3")], [v1, v2, v3], ["v2"])!.judgement).toBe("compatible");
    expect(buildPromptVersionNotice([side("A", "v1"), side("B", "v2")], [v1, v2])!.judgement).toBe("compatible");
  });
});
