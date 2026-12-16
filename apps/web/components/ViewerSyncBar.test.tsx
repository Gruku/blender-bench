// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import ViewerSyncBar from "./ViewerSyncBar";
import { ViewerSyncProvider } from "./ViewerSyncContext";

afterEach(cleanup);

function renderInGroup() {
  return render(
    <ViewerSyncProvider>
      <ViewerSyncBar />
    </ViewerSyncProvider>,
  );
}

const pressed = (name: RegExp) => screen.getByRole("button", { name }).getAttribute("aria-pressed");
const click = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));

const SETTINGS = /SYNC SETTINGS/;
const MOVEMENT = /SYNC MOVEMENT/;

describe("ViewerSyncBar", () => {
  it("starts with settings sync ON and movement sync OFF", () => {
    renderInGroup();
    expect(pressed(SETTINGS)).toBe("true");
    expect(pressed(MOVEMENT)).toBe("false");
  });

  it("lets settings sync be turned off", () => {
    renderInGroup();
    click(SETTINGS);
    expect(pressed(SETTINGS)).toBe("false");
  });

  it("lets movement sync be turned on independently of settings sync", () => {
    renderInGroup();
    click(MOVEMENT);
    expect(pressed(MOVEMENT)).toBe("true");
    expect(pressed(SETTINGS)).toBe("true");
  });

  it("renders nothing for a standalone viewer with no group to sync with", () => {
    const { container } = render(<ViewerSyncBar />);
    expect(container.innerHTML).toBe("");
  });
});
