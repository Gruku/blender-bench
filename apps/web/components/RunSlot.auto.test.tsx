// User intent: verify RunSlot's AUTO behaviour — hero overlay on 3D-default tasks until released, held on
// interaction, absent on 2D-default tasks (which warm the scene instead of mounting it).
// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, cleanup, act } from "@testing-library/react";
import RunSlot, { type SlotArtifacts } from "./RunSlot";

const prefetch = vi.fn((_u: string, _k?: string[]) => () => {});
vi.mock("@/lib/progressiveGlb", () => ({ prefetchScene: (u: string, k?: string[]) => prefetch(u, k) }));
vi.mock("./SceneViewerLazy", () => ({
  default: ({ onStageChange }: { onStageChange?: (s: string, st: string) => void }) => (
    <div data-testid="viewer">
      <button onClick={() => onStageChange?.("proxy", "ready")}>proxy</button>
      <button onClick={() => onStageChange?.("full", "ready")}>full</button>
      <button onClick={() => onStageChange?.("none", "error")}>err</button>
    </div>
  ),
}));
vi.mock("./RenderWindow", () => ({ default: ({ hidden }: { hidden: boolean }) => <div data-testid="render" data-hidden={String(hidden)} /> }));
vi.mock("./ImageModal", () => ({ useImageModal: () => ({ isOpen: false, open: vi.fn(), openScene: vi.fn() }) }));

const art: SlotArtifacts = {
  glbSrc: "/api/scene/run1", renderUrl: "/api/renders/run1/hero.png", frames: ["/api/renders/run1/hero.png"],
  videoSrc: null, orbitVideoSrc: null, label: "x", cameraSource: null,
};
const handle = (gate: "hold" | "release" | "cancelled", canReveal = false) => ({ gate, canReveal, onReveal: vi.fn(), onReadyChange: vi.fn(), onInteract: vi.fn() });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

describe("RunSlot AUTO with a video", () => {
  const splatArt: SlotArtifacts = { ...art, glbSrc: null, splatSrc: "/api/splat/run1", splatAuto: true, videoSrc: "/api/renders/run1/animation.webm" };
  it("autoVideo wins over autoSplat: the 2D window is shown, no splat viewport", () => {
    const { container } = render(<RunSlot mode="auto" title="t" artifacts={splatArt} autoSplat autoVideo auto={handle("hold")} />);
    expect(container.querySelector('[data-testid="render"]')!.getAttribute("data-hidden")).toBe("false");
    expect(container.querySelector(".rs-single")).toBeTruthy();
    expect(container.textContent).not.toMatch(/Splat Viewport/);
  });
  it("without autoVideo the same run still opens the splat (the render window is not mounted)", () => {
    const { container } = render(<RunSlot mode="auto" title="t" artifacts={splatArt} autoSplat auto={handle("hold")} />);
    expect(container.querySelector('[data-testid="render"]')).toBeNull();
  });
  it("autoVideo does not warm the GLB (the 3D view is an explicit choice then)", () => {
    render(<RunSlot mode="auto" title="t" artifacts={{ ...art, videoSrc: "/api/renders/run1/animation.webm" }} autoVideo auto={handle("hold")} />);
    expect(prefetch).not.toHaveBeenCalled();
  });
  it("a slot without its own video ignores autoVideo", () => {
    const { container } = render(<RunSlot mode="auto" title="t" artifacts={{ ...splatArt, videoSrc: null }} autoSplat autoVideo auto={handle("hold")} />);
    expect(container.querySelector('[data-testid="render"]')).toBeNull();
  });
  it("an explicit SPLAT choice still shows the splat", () => {
    const { container } = render(<RunSlot mode="splat" title="t" artifacts={splatArt} autoVideo auto={handle("hold")} />);
    expect(container.querySelector('[data-testid="render"]')).toBeNull();
  });
});

describe("RunSlot AUTO", () => {
  it("3D-default: 3D layout with the hero held over the canvas, 2D window hidden", () => {
    const { container, getByAltText } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("hold")} />);
    expect(container.querySelector(".rs-single")).toBeTruthy();
    expect(getByAltText(/Hero render/).getAttribute("data-auto-hero")).toBe("wait");
    expect(container.querySelector('[data-testid="render"]')!.getAttribute("data-hidden")).toBe("true");
  });
  it("reports ready only for the FULL scene, never the proxy", () => {
    const h = handle("hold");
    const { getByText } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={h} />);
    fireEvent.click(getByText("proxy"));
    expect(h.onReadyChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(getByText("full"));
    expect(h.onReadyChange).toHaveBeenLastCalledWith(true);
  });
  it("any pointer/wheel/touch/key interaction on the held hero cancels the transition", () => {
    const h = handle("hold");
    const { getByAltText } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={h} />);
    const img = getByAltText(/Hero render/);
    fireEvent.pointerDown(img); fireEvent.wheel(img); fireEvent.touchStart(img);
    expect(h.onInteract).toHaveBeenCalledTimes(3);
    expect(img.getAttribute("tabindex")).toBeNull();
  });
  it("cancelled keeps the hero in place", () => {
    const { getByAltText } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("cancelled")} />);
    expect(getByAltText(/Hero render/).getAttribute("data-auto-hero")).toBe("held");
  });
  it("after a cancel, a 3D READY control appears only once the scene is ready and reveals on click", () => {
    const h = handle("cancelled", true);
    const { getByText, queryByText, rerender } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={h} />);
    fireEvent.click(getByText("3D READY"));
    expect(h.onReveal).toHaveBeenCalled();
    rerender(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("cancelled", false)} />);
    expect(queryByText("3D READY")).toBeNull();
  });
  it("a no-GLB pane reports ready immediately so it cannot hold the group", () => {
    const h = handle("hold");
    render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={{ ...art, glbSrc: null }} auto={h} />);
    expect(h.onReadyChange).toHaveBeenLastCalledWith(true);
  });
  it("an errored pane counts as settled for the group but keeps its own hero up", () => {
    const h = handle("hold");
    const { getByText, getByAltText, rerender } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={h} />);
    fireEvent.click(getByText("err"));
    expect(h.onReadyChange).toHaveBeenLastCalledWith(true);
    rerender(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("release")} />);
    expect(getByAltText(/Hero render/).getAttribute("data-auto-hero")).not.toBe("out");
  });
  it("a 3D-default pane with no hero render holds a neutral cover until released", () => {
    const { container } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={{ ...art, frames: [] }} auto={handle("hold")} />);
    expect(container.querySelector(".auto-hero-blank")).toBeTruthy();
  });
  it("once released the hero never comes back, even if the gate falls back to hold", () => {
    vi.useFakeTimers();
    const { rerender, queryByAltText } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("release")} />);
    act(() => { vi.advanceTimersByTime(700); });
    rerender(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("hold")} />);
    expect(queryByAltText(/Hero render/)).toBeNull();
  });
  it("release fades the hero out, then removes it", () => {
    vi.useFakeTimers();
    const { queryByAltText } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("release")} />);
    expect(queryByAltText(/Hero render/)!.getAttribute("data-auto-hero")).toBe("out");
    act(() => { vi.advanceTimersByTime(700); });
    expect(queryByAltText(/Hero render/)).toBeNull();
  });
  it("2D-default: stays on the 2D hero, no 3D mounted, scene warmed in the background", () => {
    const { container, queryByTestId, queryByAltText } = render(<RunSlot mode="auto" defaultView="2d" title="t" artifacts={art} auto={handle("hold")} />);
    expect(queryByTestId("viewer")).toBeNull();
    expect(queryByAltText(/Hero render/)).toBeNull();
    expect(container.querySelector('[data-testid="render"]')!.getAttribute("data-hidden")).toBe("false");
    expect(prefetch).toHaveBeenCalledWith("/api/scene/run1", ["proxy"]);
  });
  it("does not mount the viewer while the saved/URL mode is still unread", () => {
    const { queryByTestId } = render(<RunSlot mode="auto" defaultView="3d" title="t" artifacts={art} auto={handle("hold")} pending />);
    expect(queryByTestId("viewer")).toBeNull();
  });
  it("explicit modes ignore the AUTO machinery", () => {
    const { container, queryByAltText } = render(<RunSlot mode="both" defaultView="2d" title="t" artifacts={art} auto={handle("hold")} />);
    expect(container.querySelector(".rs-both")).toBeTruthy();
    expect(queryByAltText(/Hero render/)).toBeNull();
    expect(prefetch).not.toHaveBeenCalled();
  });
});
