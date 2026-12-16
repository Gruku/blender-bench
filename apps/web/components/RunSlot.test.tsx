// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
vi.mock("./SceneViewerLazy", () => ({ default: ({ src }: { src: string }) => <div data-testid="scene">{src}</div> }));
vi.mock("./RenderWindow", () => ({ default: () => <div>Render</div> }));
import RunSlot, { type SlotArtifacts } from "./RunSlot";
afterEach(cleanup);
it("puts the final render before the independently loading 3D viewer in Both mode", () => {
  render(<RunSlot mode="both" title="A" artifacts={artifacts} />);
  const renderPanel = screen.getByText("Render");
  const viewer = screen.getByTestId("scene");
  expect(renderPanel.compareDocumentPosition(viewer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(viewer.closest("[hidden]")).toBeNull();
  expect(screen.queryByRole("note")).toBeNull();
});
const artifacts: SlotArtifacts = { glbSrc: "/scene/a", previewGlbSrc: null, renderUrl: "/hero.png", frames: [], videoSrc: null, orbitVideoSrc: null, label: "blind", cameraSource: null };
it("does not mount 3D in render-only mode; preserves an opened viewer across toggles", () => {
  const { rerender } = render(<RunSlot mode="2d" title="A" artifacts={artifacts} />);
  expect(screen.queryByTestId("scene")).toBeNull();
  rerender(<RunSlot mode="3d" title="A" artifacts={artifacts} />);
  expect(screen.getByTestId("scene").textContent).toBe("/scene/a");
  rerender(<RunSlot mode="2d" title="A" artifacts={artifacts} />);
  expect(screen.getByTestId("scene")).toBeTruthy();
  rerender(<RunSlot mode="2d" title="B" artifacts={{ ...artifacts, glbSrc: "/scene/b" }} />);
  expect(screen.queryByTestId("scene")).toBeNull();
});
