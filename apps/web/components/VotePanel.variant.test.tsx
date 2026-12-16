// @vitest-environment jsdom
// User intent: an animated-version pair shows, under each side, the still of the scene that side was animated from ("Scene
// before animation"), blind (token URLs only), with a note when that scene is gone; a normal pair shows no strip.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, within, fireEvent } from "@testing-library/react";
import VotePanel, { type PairData, type SlotData } from "./VotePanel";
import { DimensionVoteProvider } from "./DimensionVote";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const openImage = vi.hoisted(() => vi.fn());
vi.mock("./ImageModal", () => ({ useImageModal: () => ({ isOpen: false, open: openImage, openScene: vi.fn() }) }));

const slot = (t: string, extra: Partial<SlotData> = {}): SlotData => ({ token: t, glbSrc: null, renderUrl: null, frames: [], videoSrc: `/api/vote-asset/${t}/animation.webm`, orbitVideoSrc: null, cameraSource: null, ...extra });
const pair = (a: SlotData, b: SlotData): PairData => ({ task: "arm~animate", prompt: "x", animated: true, deliverable: "video", a, b, isSideSwap: false, isRepeat: false, lens: null });

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const mount = (p: PairData) => render(
  <DimensionVoteProvider tokenA={p.a.token} tokenB={p.b.token} pairLens={null}><VotePanel pair={p} /></DimensionVoteProvider>,
);

describe("VotePanel scene-before-animation strip", () => {
  it("shows each side's own source still, from its blind token URL", () => {
    mount(pair(slot("ta", { sourceStill: { url: "/api/vote-asset/sa/hero.png" } }), slot("tb", { sourceStill: { url: "/api/vote-asset/sb/hero.png" } })));
    for (const [id, token] of [["a", "sa"], ["b", "sb"]] as const) {
      const strip = screen.getByTestId(`source-strip-${id}`);
      expect(within(strip).getByText("SCENE BEFORE ANIMATION")).toBeTruthy();
      const img = within(strip).getByRole("img") as HTMLImageElement;
      expect(img.getAttribute("src")).toContain(`/api/vote-asset/${token}/hero.png`);
      expect(img.getAttribute("alt")).toBe(`Scene before animation, slot ${id.toUpperCase()}`);
    }
  });

  it("clicking a still enlarges it at full size", () => {
    mount(pair(slot("ta", { sourceStill: { url: "/api/vote-asset/sa/hero.png" } }), slot("tb", { sourceStill: null })));
    fireEvent.click(within(screen.getByTestId("source-strip-a")).getByRole("button"));
    expect(openImage).toHaveBeenCalledWith("/api/vote-asset/sa/hero.png", "Scene before animation, slot A");
  });

  it("says so when a side's source scene is no longer available, without hiding the other side's still", () => {
    mount(pair(slot("ta", { sourceStill: null }), slot("tb", { sourceStill: { url: "/api/vote-asset/sb/hero.png" } })));
    expect(within(screen.getByTestId("source-strip-a")).queryByRole("img")).toBeNull();
    expect(within(screen.getByTestId("source-strip-a")).getByText(/not available/)).toBeTruthy();
    expect(within(screen.getByTestId("source-strip-b")).getByRole("img")).toBeTruthy();
  });

  it("a normal pair has no strip", () => {
    mount({ ...pair(slot("ta"), slot("tb")), task: "arm", animated: false, deliverable: "scene" });
    expect(screen.queryByTestId("source-strip-a")).toBeNull();
    expect(screen.queryByText("SCENE BEFORE ANIMATION")).toBeNull();
  });
});

describe("VotePanel view bar", () => {
  const viewBar = () => screen.queryAllByRole("group", { name: "View mode" });

  it("a video pair has no view bar", () => {
    mount(pair(slot("ta"), slot("tb")));
    expect(viewBar()).toHaveLength(0);
    expect(screen.queryByText("no 3D scene")).toBeNull();
  });

  it("a scene pair still has it, and a video pair before it leaves nothing behind", () => {
    mount(pair(slot("ta"), slot("tb")));
    cleanup();
    mount({ ...pair(slot("ta"), slot("tb")), task: "arm", animated: false, deliverable: "scene" });
    expect(viewBar().length).toBeGreaterThan(0);
    expect(localStorage.getItem("bench:view-mode")).toBeNull();
  });
});
