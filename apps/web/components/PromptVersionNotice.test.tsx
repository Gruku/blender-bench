// @vitest-environment jsdom
// Verifies the notice renders per-side versions and the diff, honestly marks unknowns.
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import PromptVersionNotice from "./PromptVersionNotice";
import { buildPromptVersionNotice } from "@/lib/promptVersions";

const v1 = { version: "v1", prompt: "A single goldfish." };
const v2 = { version: "v2", prompt: "A goldfish wearing a tiny gold crown." };

describe("PromptVersionNotice", () => {
  afterEach(cleanup);

  it("shows the different-versions heading, both side labels and the added words", () => {
    const notice = buildPromptVersionNotice(
      [{ label: "Slot A", recorded: "v1", mode: "full" }, { label: "Slot B", recorded: "v2", mode: "full" }],
      [v1, v2],
    )!;
    const { container } = render(<PromptVersionNotice notice={notice} />);
    expect(screen.getByText(/The two runs were generated from different versions of this prompt/)).toBeTruthy();
    expect(screen.getByText("Slot A")).toBeTruthy();
    expect(screen.getByText(/What changed: v1/)).toBeTruthy();
    expect(container.querySelector("ins.pv-add")?.textContent).toContain("crown");
    expect(container.querySelector("details")).not.toBeNull();
  });

  it("says 'prompt version unknown' for a run with no recorded version", () => {
    const notice = buildPromptVersionNotice(
      [{ label: "Slot A", recorded: null, mode: "full" }, { label: "Slot B", recorded: "v2", mode: "full" }],
      [v1, v2],
    )!;
    render(<PromptVersionNotice notice={notice} />);
    expect(screen.getByText("prompt version unknown")).toBeTruthy();
    expect(screen.queryByText(/What changed/)).toBeNull();
  });

  it("says the diff is unavailable when a body cannot be found", () => {
    const notice = buildPromptVersionNotice(
      [{ label: "A", recorded: "v1", mode: "full" }, { label: "B", recorded: "v9", mode: "full" }],
      [v1, v2],
    )!;
    render(<PromptVersionNotice notice={notice} />);
    expect(screen.getByText(/is not available, so the difference cannot be shown/)).toBeTruthy();
  });

  it("shows the BREAKING banner with the diff open when the runs sit in different epochs", () => {
    const notice = buildPromptVersionNotice(
      [{ label: "A", recorded: "v1", mode: "full" }, { label: "B", recorded: "v2", mode: "full" }],
      [v1, v2],
      ["v2"],
    )!;
    const { container } = render(<PromptVersionNotice notice={notice} />);
    expect(screen.getByText("BREAKING PROMPT CHANGE: these runs are not comparable")).toBeTruthy();
    expect(container.querySelector("[data-judgement='breaking']")).not.toBeNull();
    expect(container.querySelector("details")?.hasAttribute("open")).toBe(true);
  });

  it("keeps the calm wording for a compatible difference", () => {
    const notice = buildPromptVersionNotice(
      [{ label: "A", recorded: "v1", mode: "full" }, { label: "B", recorded: "v2", mode: "full" }],
      [v1, v2],
    )!;
    const { container } = render(<PromptVersionNotice notice={notice} />);
    expect(screen.queryByText(/BREAKING/)).toBeNull();
    expect(screen.getByText(/different versions of this prompt \(a compatible change\)/)).toBeTruthy();
    expect(container.querySelector("details")?.hasAttribute("open")).toBe(false);
  });
});
