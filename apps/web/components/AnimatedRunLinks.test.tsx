// @vitest-environment jsdom
// User intent: the run page ties an animated version to the scene it came from, both ways, and says plainly when that scene
// is archived, gone or finished again, or when the animation has no motion.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AnimatedFromCard, AnimatedVersions } from "./AnimatedRunLinks";
import type { RunSummary } from "@/lib/runsData";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
afterEach(cleanup);

const run = (over: Record<string, unknown> = {}) => ({
  id: "arm~animate__sonnet-5__r2__20261201-120000", task: "arm~animate", contestant: "sonnet-5/raw", round: 2, stamp: "20261201-120000", status: "ok", renderFiles: ["hero.png"], noMotion: null,
  variant: { kind: "animate", baseTask: "arm", sourceRunId: "arm__sonnet-5__r1__20261201-100000", sourceSceneSha256: null, sourceFinishedAt: null, templateVersion: "v1", hint: "it waves" },
  ...over,
}) as unknown as RunSummary;
const source = { id: "arm__sonnet-5__r1__20261201-100000", round: 1, stamp: "20261201-100000", renderFiles: ["hero.png"] } as unknown as RunSummary;

describe("AnimatedFromCard", () => {
  it("links to the source run with its still and shows the hint, no chip while the source is active", () => {
    render(<AnimatedFromCard run={run()} source={source} state="active" />);
    expect(screen.getByTestId("animated-from-link").getAttribute("href")).toBe("/runs/arm__sonnet-5__r1__20261201-100000");
    expect(screen.getByTestId("animated-from-still").querySelector("img")).toBeTruthy();
    expect(screen.getByText(/it waves/)).toBeTruthy();
    expect(screen.queryByTestId("source-state-chip")).toBeNull();
    expect(screen.queryByTestId("no-motion-chip")).toBeNull();
  });

  it.each([["archived", "SOURCE ARCHIVED"], ["changed", "SOURCE FINISHED AGAIN"]] as const)("says %s", (state, label) => {
    render(<AnimatedFromCard run={run()} source={source} state={state} />);
    expect(screen.getByTestId("source-state-chip").textContent).toBe(label);
    expect(screen.getByTestId("animated-from-link")).toBeTruthy();
  });

  it("a deleted source has no link or still, and says so", () => {
    render(<AnimatedFromCard run={run()} source={null} state="deleted" />);
    expect(screen.queryByTestId("animated-from-link")).toBeNull();
    expect(screen.getByText("scene not available")).toBeTruthy();
    expect(screen.getByTestId("source-state-chip").textContent).toBe("SOURCE NOT AVAILABLE");
  });

  it("flags a run proven to have no motion, and not an unknown one", () => {
    render(<AnimatedFromCard run={run({ noMotion: true })} source={source} state="active" />);
    expect(screen.getByTestId("no-motion-chip")).toBeTruthy();
    cleanup();
    render(<AnimatedFromCard run={run({ noMotion: null })} source={source} state="active" />);
    expect(screen.queryByTestId("no-motion-chip")).toBeNull();
  });

  it("renders nothing for a run that is not an animated version", () => {
    const { container } = render(<AnimatedFromCard run={run({ variant: null })} source={null} state="deleted" />);
    expect(container.textContent).toBe("");
  });
});

describe("AnimatedVersions", () => {
  it("lists the animations made from a scene, each linking to its run", () => {
    render(<AnimatedVersions versions={[run(), run({ id: "arm~animate__sonnet-5__r3__20261201-130000", round: 3, noMotion: true })]} />);
    const rows = screen.getAllByTestId("animated-version");
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute("href")).toBe("/runs/arm~animate__sonnet-5__r2__20261201-120000");
    expect(rows[1].textContent).toContain("NO MOTION");
  });
  it("renders nothing without animations", () => {
    const { container } = render(<AnimatedVersions versions={[]} />);
    expect(container.textContent).toBe("");
  });
});
