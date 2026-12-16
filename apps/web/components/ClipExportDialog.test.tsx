// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
const mocks = vi.hoisted(() => ({ exporter: vi.fn(), png: vi.fn(), download: vi.fn() }));
vi.mock("@/lib/clipExport", () => ({ ClipExporter: mocks.exporter, exportRenderComparison: mocks.png, downloadBlob: mocks.download }));
vi.mock("./ViewerSyncContext", () => ({ useViewerSync: () => null }));
import ClipExportDialog from "./ClipExportDialog";
afterEach(() => { cleanup(); vi.clearAllMocks(); });
it("PNG-only exports work without creating a 3D exporter and reproduce the selected format", async () => {
  mocks.png.mockResolvedValue(new Blob(["png"], { type: "image/png" }));
  render(<ClipExportDialog models={[{ slug: "a", label: "Astra" }, { slug: "b", label: "Fable" }]} currentTask="village" clipTasks={[{ id: "village", title: "Village", prompt: "Build it" }]} clipIndex={["a", "b"].map(contestant => ({ contestant, task: "village", label: contestant, glbSrc: null, renderUrl: `/${contestant}.png`, cost: 1, toolCalls: null, done: true, rating: null, cameraSource: "model" }))} onClose={() => {}} />);
  fireEvent.click(screen.getByLabelText(/WebM video/));
  fireEvent.click(screen.getByLabelText(/Animated GIF/));
  fireEvent.click(screen.getByLabelText(/Final renders PNG/));
  expect(screen.getByText(/npm run clips/).textContent).toContain("--formats png");
  fireEvent.click(screen.getByRole("button", { name: "EXPORT COMPARISON" }));
  await waitFor(() => expect(screen.getByText(/Exported 1 file/)).toBeTruthy());
  expect(mocks.exporter).not.toHaveBeenCalled();
  expect(mocks.png).toHaveBeenCalledTimes(1);
  expect(mocks.download.mock.calls[0][1]).toBe("blenderbench__village__a-vs-b.png");
});
