// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import RenderWindow from "./RenderWindow";

// The lightbox context is mocked so the still-click handler has an `open` to call;
// no provider needed. useOrbitSyncVideo falls back to a no-op ref off /vote.
vi.mock("./ImageModal", () => ({ useImageModal: () => ({ open: vi.fn() }) }));

afterEach(cleanup);

const HERO = "/r/hero.png";
const TURN1 = "/r/turn_01.png";
const ANIM = "/r/animation.webm";
const ORBIT = "/r/orbit.webm";

/** Ordered artifact labels as the thumbnail strip presents them (the cycler order). */
function thumbOrder(): string[] {
  return screen
    .getAllByRole("button", { name: /^show / })
    .map((b) => b.getAttribute("aria-label")!.replace(/^show /, ""));
}

const activeVideo = () => document.querySelector("video.render-video") as HTMLVideoElement | null;

describe("RenderWindow ordering", () => {
  it("static run with orbit: hero leads, orbit secondary, then turntable stills", () => {
    render(<RenderWindow frames={[HERO, TURN1]} video={null} orbit={ORBIT} cameraSource="auto" hidden={false} />);
    expect(thumbOrder()).toEqual(["hero", "360° orbit", "turn 01"]);
    // The hero still leads → it is the active item, its provenance caption shown.
    expect(screen.getByText(/Render Window — hero/)).toBeTruthy();
    expect(screen.getByText(/auto-framed by the bench/)).toBeTruthy();
  });

  it("animation run with orbit: authored animation leads, then hero, orbit (distinct), turntable stills", () => {
    render(<RenderWindow frames={[HERO, TURN1]} video={ANIM} orbit={ORBIT} cameraSource="model" hidden={false} />);
    expect(thumbOrder()).toEqual(["animation", "hero", "360° orbit", "turn 01"]);
    // The animation is the default selection.
    expect(screen.getByText(/Render Window — animation/)).toBeTruthy();
    expect(activeVideo()?.getAttribute("src")).toBe(ANIM);
  });

  it("legacy run without orbit keeps its prior order and behavior exactly", () => {
    render(<RenderWindow frames={[HERO, TURN1]} video={null} orbit={null} cameraSource="auto" hidden={false} />);
    expect(thumbOrder()).toEqual(["hero", "turn 01"]);
    expect(screen.getByText(/Render Window — hero/)).toBeTruthy();
    // No video item at all.
    expect(activeVideo()).toBeNull();
  });

  it("animation-only run (no orbit): animation leads, then hero, then turntable", () => {
    render(<RenderWindow frames={[HERO, TURN1]} video={ANIM} orbit={null} cameraSource="auto" hidden={false} />);
    expect(thumbOrder()).toEqual(["animation", "hero", "turn 01"]);
  });
});

describe("RenderWindow videos", () => {
  it("posters both the animation and the orbit on the hero, with looping muted controls", () => {
    const { rerender } = render(
      <RenderWindow frames={[HERO]} video={ANIM} orbit={null} cameraSource="auto" hidden={false} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "show animation" }));
    let v = activeVideo()!;
    expect(v.getAttribute("src")).toBe(ANIM);
    expect(v.getAttribute("poster")).toBe(HERO);
    expect(v.hasAttribute("loop")).toBe(true);
    expect(v.hasAttribute("controls")).toBe(true);
    expect(v.muted || v.hasAttribute("muted")).toBe(true);

    rerender(<RenderWindow frames={[HERO]} video={null} orbit={ORBIT} cameraSource="auto" hidden={false} />);
    fireEvent.click(screen.getByRole("button", { name: "show 360° orbit" }));
    v = activeVideo()!;
    expect(v.getAttribute("src")).toBe(ORBIT);
    expect(v.getAttribute("poster")).toBe(HERO);
    expect(v.hasAttribute("loop")).toBe(true);
  });

  it("keeps orbit a distinct typed item — never labeled or captioned as animation", () => {
    render(<RenderWindow frames={[HERO]} video={null} orbit={ORBIT} cameraSource="model" hidden={false} />);
    expect(screen.queryByRole("button", { name: "show animation" })).toBeNull();
    expect(screen.getByRole("button", { name: "show 360° orbit" })).toBeTruthy();
    expect(screen.queryByText(/animation render — looping muted preview/)).toBeNull();
  });

  it("cycles from the hero still to the orbit and swaps caption", () => {
    render(<RenderWindow frames={[HERO, TURN1]} video={null} orbit={ORBIT} cameraSource="model" hidden={false} />);
    // model-camera provenance caption on the leading hero still.
    expect(screen.getByText(/camera \+ framing set up by the AI contestant/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "next artifact" }));
    expect(screen.getByText(/Render Window — 360° orbit/)).toBeTruthy();
    expect(screen.getByText(/bench camera orbit/)).toBeTruthy();
  });

  it("marks the video thumbnails with a play glyph (both videos)", () => {
    render(<RenderWindow frames={[HERO]} video={ANIM} orbit={ORBIT} cameraSource="auto" hidden={false} />);
    const anim = screen.getByRole("button", { name: "show animation" });
    const orbit = screen.getByRole("button", { name: "show 360° orbit" });
    expect(anim.className).toContain("video");
    expect(orbit.className).toContain("video");
    expect(within(anim).getByText("►")).toBeTruthy();
  });
});

describe("RenderWindow on a phone", () => {
  afterEach(() => vi.unstubAllGlobals());
  const onPhone = () => vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));

  it("plays the video bare and brings the player bar up on tap", () => {
    onPhone();
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    render(<RenderWindow frames={[HERO]} video={ANIM} orbit={null} cameraSource="auto" hidden={false} />);
    const v = activeVideo()!;
    expect(v.hasAttribute("controls")).toBe(false);
    expect(v.closest(".rw")!.classList.contains("rw-video")).toBe(true);
    fireEvent.click(v);
    expect(v.hasAttribute("controls")).toBe(true);
    expect(play).toHaveBeenCalled();
    play.mockRestore();
  });

  it("does not mark a still as a video window", () => {
    onPhone();
    render(<RenderWindow frames={[HERO]} video={null} orbit={null} cameraSource="auto" hidden={false} />);
    expect(document.querySelector(".rw-video")).toBeNull();
  });
});
