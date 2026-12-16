// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import ViewStrip from "./ViewStrip";
import { renderItems } from "@/lib/renderItems";

afterEach(cleanup);

const items = renderItems(["/r/hero.png", "/r/t1.png"], "/r/animation.webm", "/r/orbit.webm", { turns: false });
const none = { item: false, threeD: false, splat: false };

describe("ViewStrip", () => {
  it("has a tile per view, no turntable stills, and lights the one on screen", () => {
    render(
      <ViewStrip
        items={items} index={1} poster="/r/hero.png" active={{ ...none, item: true }}
        tiles={[{ kind: "3d", enabled: true, title: "3d" }, { kind: "splat", enabled: true, title: "splat" }]}
        onItem={() => {}} onTile={() => {}}
      />,
    );
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["show animation", "show hero", "show 360° orbit", "show 3D", "show SPLAT"]);
    expect(screen.getByRole("button", { name: "show hero" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "show 3D" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("a disabled SPLAT tile says why and does not fire", () => {
    const onTile = vi.fn();
    render(
      <ViewStrip items={items} index={0} poster="/r/hero.png" active={none} tiles={[{ kind: "splat", enabled: false, note: "none yet", title: "no splat yet" }]} onItem={() => {}} onTile={onTile} />,
    );
    const b = screen.getByRole("button", { name: "show SPLAT (not ready)" }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(screen.getByText("none yet")).toBeTruthy();
    // the reason is read out with the button, not only seen beside it
    expect(b.getAttribute("aria-describedby")).toBe(screen.getByText("none yet").id);
    fireEvent.click(b);
    expect(onTile).not.toHaveBeenCalled();
  });

  it("reports the clicked tile", () => {
    const onItem = vi.fn();
    const onTile = vi.fn();
    render(<ViewStrip items={items} index={0} poster="/r/hero.png" active={none} tiles={[{ kind: "3d", enabled: true, title: "3d" }]} onItem={onItem} onTile={onTile} />);
    fireEvent.click(screen.getByRole("button", { name: "show hero" }));
    fireEvent.click(screen.getByRole("button", { name: "show 3D" }));
    expect(onItem).toHaveBeenCalledWith(1);
    expect(onTile).toHaveBeenCalledWith("3d");
  });
});
