// @vitest-environment jsdom
// User intent: a labelled action group never shows as an empty box; it hides when none of its children render anything and shows once one does.
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import RunActionGroup from "./RunActionGroup";

afterEach(cleanup);
const group = () => screen.getByTestId("run-actions-splat", { hidden: true }) as HTMLElement;

describe("RunActionGroup", () => {
  it("hides when every child renders nothing", () => {
    render(<RunActionGroup label="SPLAT">{null}{false}</RunActionGroup>);
    expect(group().hidden).toBe(true);
  });

  it("shows when a child renders an element", () => {
    render(<RunActionGroup label="SPLAT"><button>GO</button></RunActionGroup>);
    expect(group().hidden).toBe(false);
  });

  it("shows once a child that rendered nothing at first appears later", async () => {
    let show: () => void = () => {};
    function Late() { const [on, setOn] = useState(false); show = () => setOn(true); return on ? <button>LATE</button> : null; }
    render(<RunActionGroup label="SPLAT"><Late /></RunActionGroup>);
    expect(group().hidden).toBe(true);
    await act(async () => { show(); await new Promise((r) => setTimeout(r, 0)); });
    expect(group().hidden).toBe(false);
  });
});
