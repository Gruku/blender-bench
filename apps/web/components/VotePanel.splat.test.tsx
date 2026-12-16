// User intent: on the blind /vote page a SPLAT choice must never make only one side render differently: SPLAT applies to both
// slots or to neither, so a voter cannot tell which side has a splat. The choice lives on the pair it was made on (never remembered).
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./ImageModal", () => ({ useImageModal: () => ({ isOpen: false, open: vi.fn() }) }));
vi.mock("./SceneViewerLazy", () => ({ default: ({ src }: { src: string }) => <div data-testid="scene">{src}</div> }));
vi.mock("./SplatViewerLazy", () => ({ default: ({ splatSrc }: { splatSrc: string }) => <div data-testid="splat">{splatSrc}</div> }));
vi.mock("./RenderWindow", () => ({ default: () => <div>Render</div> }));
import VotePanel, { type PairData, type SlotData } from "./VotePanel";
import { DimensionVoteProvider } from "./DimensionVote";

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockImplementation((q: string) => ({
    matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const slot = (token: string, splat: boolean, auto = true, glb = true): SlotData => ({
  token, glbSrc: glb ? `/api/vote-scene/${token}` : null, renderUrl: null, frames: [], videoSrc: null, orbitVideoSrc: null,
  cameraSource: null, splatSrc: splat ? `/api/vote-splat/${token}` : null, splatAuto: splat && auto,
});
const pair = (a: boolean, b: boolean, deliverable: "scene" | "glb" = "scene", autoA = true, autoB = true): PairData => ({
  task: "t", prompt: "p", a: slot("tok-a", a, autoA), b: slot("tok-b", b, autoB), isSideSwap: false, isRepeat: false, lens: null, deliverable,
});
const mixedPair = (): PairData => ({ ...pair(true, true), a: slot("tok-a", true, true, true), b: slot("tok-b", true, true, false) });
const mount = (p: PairData) =>
  render(
    <DimensionVoteProvider tokenA={p.a.token} tokenB={p.b.token} pairLens={p.lens}>
      <VotePanel pair={p} />
    </DimensionVoteProvider>,
  );

// The bar's own buttons, as a voter clicks them.
const choose = (label: string) => fireEvent.click(within(screen.getAllByRole("group", { name: "View mode" })[0]).getByRole("button", { name: label }));

it("an old remembered SPLAT is ignored and cleared: a splat on only one side renders the GLB on both sides and no SPLAT button", async () => {
  localStorage.setItem("bench:view-mode", "splat");
  mount(pair(true, false));
  expect(await screen.findAllByTestId("scene")).toHaveLength(2);
  expect(screen.queryByTestId("splat")).toBeNull();
  expect(screen.queryByText("SPLAT")).toBeNull();
  expect(screen.queryByText(/Splat Viewport/)).toBeNull();
  expect(localStorage.getItem("bench:view-mode")).toBeNull();
});

it("choosing SPLAT with a splat on both sides renders SPLAT on both", async () => {
  mount(pair(true, true, "scene", false, false));
  expect(await screen.findAllByTestId("scene")).toHaveLength(2);
  choose("SPLAT");
  expect(await screen.findAllByTestId("splat")).toHaveLength(2);
  expect(screen.queryByTestId("scene")).toBeNull();
});

it("a clicked view does not carry over to the next pair: it opens on AUTO again", async () => {
  const first = pair(true, true, "scene", false, false);
  const next: PairData = { ...first, a: { ...first.a, token: "tok-c" }, b: { ...first.b, token: "tok-d" } };
  const ui = (p: PairData) => (
    <DimensionVoteProvider tokenA={p.a.token} tokenB={p.b.token} pairLens={p.lens}>
      <VotePanel pair={p} />
    </DimensionVoteProvider>
  );
  const { rerender } = render(ui(first));
  expect(await screen.findAllByTestId("scene")).toHaveLength(2);
  choose("SPLAT");
  expect(await screen.findAllByTestId("splat")).toHaveLength(2);
  rerender(ui(next));
  expect(await screen.findAllByTestId("scene")).toHaveLength(2);
  expect(screen.queryByTestId("splat")).toBeNull();
});

// AUTO resolves per task and per pair: both sides or neither, so the view never marks a side.
it("AUTO on a scene task opens the splat on both sides when both have a finished splat, and says so", async () => {
  mount(pair(true, true));
  expect(await screen.findAllByTestId("splat")).toHaveLength(2);
  expect(screen.queryByTestId("scene")).toBeNull();
  expect(screen.getAllByText("AUTO·SPL").length).toBeGreaterThan(0);
});

it("AUTO with a finished splat on only one side keeps both sides on the GLB", async () => {
  mount(pair(true, false));
  expect(await screen.findAllByTestId("scene")).toHaveLength(2);
  expect(screen.queryByTestId("splat")).toBeNull();
  expect(screen.queryByText("AUTO·SPL")).toBeNull();
});

it("AUTO with a splat that is not done/ok on one side keeps both sides on the GLB", async () => {
  mount(pair(true, true, "scene", true, false));
  expect(await screen.findAllByTestId("scene")).toHaveLength(2);
  expect(screen.queryByTestId("splat")).toBeNull();
});

it("AUTO on a game-ready GLB task opens the GLB even when both sides have a splat", async () => {
  mount(pair(true, true, "glb"));
  expect(await screen.findAllByTestId("scene")).toHaveLength(2);
  expect(screen.queryByTestId("splat")).toBeNull();
});

// Both sides have a finished splat but only one still holds an old GLB: the pair's medium is the splat, so 3D and BOTH
// must show the splat on both sides and never the leftover GLB on one (a GLB beside a splat is a lighting bias).
for (const view of ["3d", "both", "auto"] as const) {
  it(`${view}: a pair of two splats where only one run still has a GLB shows splats on both sides, never the GLB`, async () => {
    mount(mixedPair());
    if (view !== "auto") choose(view === "3d" ? "3D" : "BOTH");
    expect(await screen.findAllByTestId("splat")).toHaveLength(2);
    expect(screen.queryByTestId("scene")).toBeNull();
  });
}
