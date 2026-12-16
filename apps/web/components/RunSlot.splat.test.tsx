// User intent: SPLAT is an opt-in view that exists only for runs with a splat; it replaces the GLB viewer,
// never loads for other modes, and a stale "splat" choice on a run without one falls back to 3D.
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
vi.mock("./SceneViewerLazy", () => ({ default: ({ src }: { src: string }) => <div data-testid="scene">{src}</div> }));
vi.mock("./SplatViewerLazy", () => ({
  default: ({ splatSrc, poster, active }: { splatSrc: string; poster?: { src: string; lqip?: string | null } | null; active?: boolean }) => (
    <div data-testid="splat" data-active={String(active)}>{splatSrc}|{poster?.src}|{poster?.lqip}</div>
  ),
}));
vi.mock("./RenderWindow", () => ({ default: () => <div>Render</div> }));
import RunSlot, { type SlotArtifacts } from "./RunSlot";
import ViewModeBar from "./ViewModeBar";
import { effectiveChoice, layoutFor } from "@/lib/autoView";
afterEach(cleanup);

const base: SlotArtifacts = {
  glbSrc: "/scene/a", previewGlbSrc: null, renderUrl: "/hero.png", frames: [], videoSrc: null, orbitVideoSrc: null,
  label: "blind", cameraSource: null, heroCameraSrc: "/cam/a",
};
const withSplat: SlotArtifacts = { ...base, splatSrc: "/api/splat/a" };

it("SPLAT mounts the splat viewer at the hero camera and unmounts the GLB viewer", () => {
  const { rerender } = render(<RunSlot mode="3d" title="A" artifacts={withSplat} />);
  expect(screen.getByTestId("scene")).toBeTruthy();
  expect(screen.queryByTestId("splat")).toBeNull();
  rerender(<RunSlot mode="splat" title="A" artifacts={withSplat} />);
  expect(screen.getByTestId("splat").textContent).toBe("/api/splat/a||");
  expect(screen.queryByTestId("scene")).toBeNull();
});

it("never loads the splat viewer in any other mode, AUTO included", () => {
  for (const mode of ["auto", "both", "3d", "2d"] as const) {
    render(<RunSlot mode={mode} title="A" artifacts={withSplat} defaultView="3d" />);
    expect(screen.queryByTestId("splat"), mode).toBeNull();
    cleanup();
  }
});

it("a remembered SPLAT on a run without a splat shows the GLB", () => {
  render(<RunSlot mode="splat" title="A" artifacts={base} />);
  expect(screen.queryByTestId("splat")).toBeNull();
  expect(screen.getByTestId("scene")).toBeTruthy();
});

it("layoutFor / effectiveChoice", () => {
  expect(layoutFor("splat", "2d", true)).toBe("splat");
  expect(layoutFor("splat", "2d", false)).toBe("3d");
  expect(layoutFor("auto", "3d", true)).toBe("3d"); // AUTO never prefers SPLAT
  expect(effectiveChoice("splat", false)).toBe("3d");
  expect(effectiveChoice("splat", true)).toBe("splat");
  expect(effectiveChoice("both", false)).toBe("both");
});

it("the view-mode bar offers SPLAT only when asked to", () => {
  const { rerender } = render(<ViewModeBar value="auto" onChange={() => {}} />);
  expect(screen.queryByText("SPLAT")).toBeNull();
  rerender(<ViewModeBar value="splat" onChange={() => {}} splatAvailable />);
  expect(screen.getByText("SPLAT").getAttribute("aria-pressed")).toBe("true");
});

it("AUTO opens the splat when the page says every slot is ready, with the hero as its poster and active only when not pending", () => {
  const art: SlotArtifacts = { ...withSplat, splatAuto: true, posterLqip: "data:image/webp;base64,AAAA", frames: ["/api/renders/r/hero.png"] };
  const { rerender } = render(<RunSlot mode="auto" title="A" artifacts={art} defaultView="3d" autoSplat />);
  const el = screen.getByTestId("splat");
  expect(el.textContent).toContain("/api/splat/a|/api/renders/r/hero.png?width=1280|data:image/webp;base64,AAAA");
  expect(el.getAttribute("data-active")).toBe("true");
  expect(screen.queryByTestId("scene")).toBeNull();
  rerender(<RunSlot mode="auto" title="A" artifacts={art} defaultView="3d" autoSplat={false} />);
  expect(screen.queryByTestId("splat")).toBeNull();
  expect(screen.getByTestId("scene")).toBeTruthy();
});

it("the GLB auto-stage offers a late splat with a SPLAT READY button that does not switch the view by itself", () => {
  const onOfferSplat = vi.fn();
  render(<RunSlot mode="auto" title="A" artifacts={base} defaultView="3d" onOfferSplat={onOfferSplat} />);
  expect(screen.queryByTestId("splat")).toBeNull();
  fireEvent.click(screen.getByText("SPLAT READY"));
  expect(onOfferSplat).toHaveBeenCalledTimes(1);
});

it("the AUTO button says what it resolved to", () => {
  const { rerender } = render(<ViewModeBar value="auto" onChange={() => {}} autoResolved="splat" />);
  expect(screen.getByText("AUTO · SPLAT")).toBeTruthy();
  rerender(<ViewModeBar value="auto" onChange={() => {}} autoResolved="3d" />);
  expect(screen.getByText("AUTO · 3D")).toBeTruthy();
  rerender(<ViewModeBar value="auto" onChange={() => {}} autoResolved="2d" />);
  expect(screen.getByText("AUTO · 2D")).toBeTruthy();
});

it("does not mount the 2D render window under SPLAT (its hidden image would download a second hero)", () => {
  const { rerender } = render(<RunSlot mode="splat" title="A" artifacts={withSplat} />);
  expect(screen.queryByText("Render")).toBeNull();
  rerender(<RunSlot mode="3d" title="A" artifacts={withSplat} />);
  expect(screen.getByText("Render")).toBeTruthy();
});

it("the inline (vote booth) AUTO label is the short one", () => {
  render(<ViewModeBar value="auto" onChange={() => {}} inline autoResolved="splat" />);
  expect(screen.getByText("AUTO·SPL")).toBeTruthy();
});
