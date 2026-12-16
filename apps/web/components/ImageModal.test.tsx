// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { ImageModalProvider, useImageModal } from "./ImageModal";

// The fullscreen modal hosts a real three.js viewer; stub it so the provider's
// open/close + isOpen wiring can be tested in jsdom without WebGL.
vi.mock("./SceneViewerLazy", () => ({
  default: ({ src, label, inModal }: { src: string; label: string; inModal?: boolean }) => (
    <div data-testid="scene-stub" data-in-modal={String(!!inModal)}>
      {label}:{src}
    </div>
  ),
}));

// A consumer that surfaces `isOpen` (the gate the vote booth reads to suspend its
// hotkeys) and a button that opens the fullscreen 3D modal, as SceneViewer does.
function Harness() {
  const { openScene, isOpen } = useImageModal();
  return (
    <div>
      <span data-testid="gate">{isOpen ? "open" : "closed"}</span>
      <button onClick={() => openScene({ src: "/api/scene/run-x", label: "cabin-pond" })}>expand</button>
    </div>
  );
}

const gate = () => screen.getByTestId("gate").textContent;

describe("ImageModalProvider — fullscreen 3D modal", () => {
  afterEach(cleanup);

  it("is closed with the gate down until openScene is called", () => {
    render(
      <ImageModalProvider>
        <Harness />
      </ImageModalProvider>,
    );
    expect(gate()).toBe("closed");
    expect(screen.queryByTestId("scene-stub")).toBeNull();
  });

  it("opens the modal, raises the isOpen gate, and hosts the viewer as a modal instance", () => {
    render(
      <ImageModalProvider>
        <Harness />
      </ImageModalProvider>,
    );
    fireEvent.click(screen.getByText("expand"));

    // The gate the booth reads flips to open — this is what suspends vote hotkeys.
    expect(gate()).toBe("open");
    expect(screen.getByText("3D Viewport — cabin-pond")).toBeTruthy();
    const stub = screen.getByTestId("scene-stub");
    expect(stub.textContent).toBe("cabin-pond:/api/scene/run-x");
    // The hosted viewer runs as a modal instance (keys live, no nested expand).
    expect(stub.getAttribute("data-in-modal")).toBe("true");
  });

  it("closes on Esc and lowers the gate", () => {
    render(
      <ImageModalProvider>
        <Harness />
      </ImageModalProvider>,
    );
    fireEvent.click(screen.getByText("expand"));
    expect(gate()).toBe("open");

    fireEvent.keyDown(window, { key: "Escape" });

    expect(gate()).toBe("closed");
    expect(screen.queryByTestId("scene-stub")).toBeNull();
  });

  it("closes on the window close button", () => {
    render(
      <ImageModalProvider>
        <Harness />
      </ImageModalProvider>,
    );
    fireEvent.click(screen.getByText("expand"));

    fireEvent.click(screen.getByLabelText("close"));

    expect(gate()).toBe("closed");
    expect(screen.queryByTestId("scene-stub")).toBeNull();
  });
});
