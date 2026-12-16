// User intent: the texture inspector must say plainly what a GLB carries, show which texture is selected, and close with Esc or its button.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import TextureInspector from "./TextureInspector";
import type { TextureEntry } from "@/lib/textureInspect";

const entry = (over: Partial<TextureEntry> = {}): TextureEntry => ({
  id: "t0", name: "hull_albedo", width: 1024, height: 512, mime: "image/png", format: "PNG", bytes: 412 * 1024, previewable: true,
  image: { width: 1024, height: 512 }, colorSpace: "srgb", uses: [{ material: "Hull", slot: "Base colour" }, { material: "Glass", slot: "Emissive" }], ...over,
});
const props = { layout: "side" as const, sideWidth: 360, onClose: () => {} };

afterEach(cleanup);
// jsdom has no canvas: the thumbnails and the large view then simply stay empty, which is all these tests need.
HTMLCanvasElement.prototype.getContext = (() => null) as unknown as HTMLCanvasElement["getContext"];

describe("TextureInspector", () => {
  it("says so plainly when the GLB carries no textures", () => {
    render(<TextureInspector {...props} entries={[]} state="ready" />);
    expect(screen.getByTestId("ti-empty").textContent).toContain("No textures: materials are flat colours.");
    expect(screen.queryByTestId("ti-item")).toBeNull();
  });
  it("waits for the full scene and reports a failed load instead of showing an empty list", () => {
    const { rerender } = render(<TextureInspector {...props} entries={null} state="loading" />);
    expect(screen.getByTestId("ti-state").textContent).toContain("Waiting for it");
    rerender(<TextureInspector {...props} entries={null} state="failed" />);
    expect(screen.getByTestId("ti-state").textContent).toContain("did not load");
  });
  it("lists every texture with its slots, size, format and bytes, and marks the selected one", () => {
    const entries = [entry(), entry({ id: "t1", name: "hull_normal", width: 256, height: 256, format: "WebP", bytes: 20000, uses: [{ material: "Hull", slot: "Normal" }] })];
    render(<TextureInspector {...props} entries={entries} state="ready" />);
    const items = screen.getAllByTestId("ti-item");
    expect(items).toHaveLength(2);
    expect(screen.getByTestId("ti-count").textContent).toBe("2 images");
    expect(items[0].textContent).toContain("Base colour · Hull");
    expect(items[0].textContent).toContain("Emissive · Glass");
    expect(items[0].textContent).toContain("1024 × 512 · PNG · 412 KB");
    expect(items[0].getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("ti-selected").textContent).toBe("hull_albedo");
    fireEvent.click(items[1]);
    expect(items[1].getAttribute("aria-pressed")).toBe("true");
    expect(items[0].getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("ti-selected").textContent).toBe("hull_normal");
    expect(within(screen.getByTestId("ti-detail")).getByText("Normal")).toBeTruthy();
  });
  it("offers the channel toggles and keeps the choice across textures", () => {
    const entries = [entry(), entry({ id: "t1", name: "n" })];
    render(<TextureInspector {...props} entries={entries} state="ready" />);
    const g = () => document.querySelector('[data-channel="g"]') as HTMLButtonElement;
    expect(["rgb", "r", "g", "b", "a"].every((c) => document.querySelector(`[data-channel="${c}"]`))).toBe(true);
    expect(document.querySelector('[data-channel="rgb"]')!.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(g());
    expect(g().getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getAllByTestId("ti-item")[1]);
    expect(g().getAttribute("aria-pressed")).toBe("true");
  });
  it("explains a texture the browser cannot draw instead of showing a blank view", () => {
    render(<TextureInspector {...props} entries={[entry({ previewable: false, format: "KTX2", mime: "image/ktx2" })]} state="ready" />);
    expect(screen.getByTestId("ti-nopreview").textContent).toContain("GPU-compressed");
  });
  it("closes with the visible button and with Esc", () => {
    const onClose = vi.fn();
    render(<TextureInspector {...props} onClose={onClose} entries={[entry()]} state="ready" />);
    fireEvent.click(screen.getByRole("button", { name: "Close texture inspector" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
  it("docks as a side panel or a sheet", () => {
    const { rerender } = render(<TextureInspector {...props} entries={[]} state="ready" />);
    expect(screen.getByTestId("texture-inspector").getAttribute("data-layout")).toBe("side");
    expect((screen.getByTestId("texture-inspector") as HTMLElement).style.width).toBe("360px");
    rerender(<TextureInspector {...props} layout="sheet" entries={[]} state="ready" />);
    expect(screen.getByTestId("texture-inspector").getAttribute("data-layout")).toBe("sheet");
    // A sheet is an ordinary block in the page's flow (rendered where the viewer put it), not a window-fixed overlay.
    expect(screen.getByTestId("texture-inspector").parentElement).toBe(document.body.firstElementChild);
  });
  it("shows generic names in a blind vote and the real ones elsewhere", () => {
    const entries = [entry({ name: "dragon_scales" })];
    const { rerender } = render(<TextureInspector {...props} anonymous entries={entries} state="ready" />);
    expect(screen.getByTestId("ti-selected").textContent).toBe("Texture 1");
    expect(screen.getByTestId("texture-inspector").textContent).not.toMatch(/dragon|Hull|Glass/);
    expect(screen.getByTestId("texture-inspector").textContent).toContain("Base colour · Material 1");
    rerender(<TextureInspector {...props} entries={entries} state="ready" />);
    expect(screen.getByTestId("ti-selected").textContent).toBe("dragon_scales");
  });
  it("hides the list on request so the picture gets the room, and flipping back keeps the selection", () => {
    const entries = [entry(), entry({ id: "t1", name: "n" })];
    render(<TextureInspector {...props} entries={entries} state="ready" />);
    fireEvent.click(screen.getAllByTestId("ti-item")[1]);
    fireEvent.click(screen.getByTestId("ti-list-toggle"));
    expect(screen.queryByTestId("ti-item")).toBeNull();
    expect(screen.getByTestId("ti-selected").textContent).toBe("n");
    fireEvent.click(screen.getByTestId("ti-list-toggle"));
    expect(screen.getAllByTestId("ti-item")[1].getAttribute("aria-pressed")).toBe("true");
  });
  it("closes only the newest of several open inspectors on Esc", () => {
    const first = vi.fn();
    const second = vi.fn();
    render(<TextureInspector {...props} onClose={first} entries={[]} state="ready" />);
    const b = render(<TextureInspector {...props} onClose={second} entries={[]} state="ready" />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    b.unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(first).toHaveBeenCalledTimes(1);
  });
  it("leaves Esc alone while the pointer is locked (fly mode)", () => {
    const onClose = vi.fn();
    render(<TextureInspector {...props} onClose={onClose} entries={[]} state="ready" />);
    Object.defineProperty(document, "pointerLockElement", { value: document.body, configurable: true });
    fireEvent.keyDown(window, { key: "Escape" });
    Object.defineProperty(document, "pointerLockElement", { value: null, configurable: true });
    expect(onClose).not.toHaveBeenCalled();
  });
});
