// @vitest-environment jsdom
// User intent: the scene picker is keyboard-first (type to search, arrows, Enter, Esc), shows the current scene on the closed
// control, spells out the check mark, and keeps internal scenes behind a visible toggle.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import ScenePicker from "./ScenePicker";
import type { SceneEntry } from "@/lib/scenePicker";

afterEach(cleanup);

const e = (id: string, over: Partial<SceneEntry> = {}): SceneEntry => ({
  id, title: id, category: "props", runs: 2, status: "active", animated: false, deliverable: "scene", thumb: null, lqip: null, newest: "", ...over,
});
const scenes = [
  e("village", { title: "Abandoned village", runs: 20, category: "environments", thumb: "/api/renders/r1/hero.png" }),
  e("chest", { title: "Treasure chest", runs: 6, matchup: true }),
  e("otter", { title: "Otter swim", runs: 3, animated: true, category: "animation" }),
  e("engine4d-fan", { title: "engine4d-fan", runs: 2, status: "untracked", category: "" }),
];

function setup(over: Partial<React.ComponentProps<typeof ScenePicker>> = {}) {
  const onSelect = vi.fn();
  render(<ScenePicker scenes={scenes} value="village" onSelect={onSelect} matchLegend="every selected model ran this scene" {...over} />);
  return onSelect;
}
const open = () => fireEvent.click(screen.getByRole("button", { name: /open the scene picker/i }));
const options = () => screen.queryAllByRole("option").map((o) => o.querySelector(".sp-title")?.textContent);

describe("ScenePicker", () => {
  it("shows the current scene on the closed control, with its preview", () => {
    setup();
    const ctl = screen.getByRole("button", { name: /Scene: Abandoned village/ });
    expect(within(ctl).getByText("Abandoned village")).toBeTruthy();
    expect(within(ctl).getByText(/20 runs · environments/)).toBeTruthy();
    expect(ctl.querySelector("img")?.getAttribute("src")).toContain("width=160");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens with search focused, lists active scenes, and keeps internal ones behind the toggle", () => {
    setup();
    open();
    expect(document.activeElement).toBe(screen.getByRole("combobox"));
    expect(options()).toEqual(["Abandoned village", "Treasure chest", "Otter swim"]);
    fireEvent.click(screen.getByLabelText(/Show archived, calibration and no-task-file scenes/));
    expect(options()).toContain("engine4d-fan");
    expect(screen.getByRole("heading", { name: /NO TASK FILE/ })).toBeTruthy();
  });

  it("explains the check mark and filters on it", () => {
    setup();
    open();
    expect(screen.getByText(/✓ = every selected model ran this scene/)).toBeTruthy();
    expect(screen.getByText("✓ all selected ran it")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /HAS ALL SELECTED/ }));
    expect(options()).toEqual(["Treasure chest"]);
  });

  it("types to search, arrows to move, Enter to pick, and returns focus to the control", () => {
    const onSelect = setup();
    open();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "otter" } });
    expect(options()).toEqual(["Otter swim"]);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toMatch(/opt-otter$/);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("otter");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /open the scene picker/i }));
  });

  it("closes on Escape without picking, and on a click of the backdrop", () => {
    const onSelect = setup();
    open();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    open();
    fireEvent.mouseDown(document.querySelector(".sp-backdrop")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("picking the current scene again does not navigate", () => {
    const onSelect = setup();
    open();
    fireEvent.click(screen.getAllByRole("option")[0]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("offers an All scenes card first when asked, and drops it once a filter narrows the list", () => {
    const onSelect = setup({ all: { runs: 417 }, value: "all" });
    open();
    expect(options()[0]).toBe("All scenes");
    expect(screen.getByText(/417 runs/, { selector: ".sp-sub" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "chest" } });
    expect(options()).toEqual(["Treasure chest"]);
    fireEvent.click(screen.getAllByRole("option")[0]);
    expect(onSelect).toHaveBeenCalledWith("chest");
  });

  it("says when the only matches are hidden internal scenes, and shows them on request", () => {
    setup();
    open();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "engine4d" } });
    expect(options()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /SHOW 1 MATCHING/ }));
    expect(options()).toEqual(["engine4d-fan"]);
  });

  it("starts every opening with an empty search", () => {
    setup();
    open();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "otter" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    open();
    expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("");
    expect(options()).toHaveLength(3);
  });

  it("makes the page behind inert while open, restores it on close, and returns focus to the control", () => {
    setup();
    const ctl = screen.getByRole("button", { name: /open the scene picker/i });
    open();
    expect(ctl.hasAttribute("inert")).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ctl.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(ctl);
  });

  it("keys work wherever focus sits, and are not seen by the page behind", () => {
    const seen = vi.fn();
    document.addEventListener("keydown", seen);
    const onSelect = setup();
    open();
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: "t" });
    expect(document.activeElement).toBe(screen.getByRole("combobox"));
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("chest");
    expect(seen).not.toHaveBeenCalled();
    document.removeEventListener("keydown", seen);
  });

  it("keeps Tab inside the panel", () => {
    setup();
    open();
    const close = screen.getByRole("button", { name: /CLOSE/ });
    const stops = Array.from(document.querySelectorAll<HTMLElement>(".sp-panel button, .sp-panel input")).filter((n) => !(n as HTMLButtonElement).disabled);
    const last = stops[stops.length - 1];
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("combobox").closest(".sp-panel")!.querySelector("button, input") /* first stop */);
    expect(stops[0]).toBe(close);
    (document.activeElement as HTMLElement).focus();
    fireEvent.keyDown(stops[0], { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("sorts with visible buttons", () => {
    setup();
    open();
    fireEvent.click(screen.getByRole("button", { name: "A–Z" }));
    expect(options()).toEqual(["Abandoned village", "Otter swim", "Treasure chest"]);
  });
});
