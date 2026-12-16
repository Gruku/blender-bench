// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { exportRenderComparison, type ClipSpec } from "./clipExport";
const drawImage = vi.fn();
const fillText = vi.fn();
const loaded: string[] = [];
const spec: ClipSpec = { title: "Village", prompt: "A village", zoom: 2, panels: [
  { label: "Astra", glbSrc: null, renderUrl: "/a.png", chips: ["$0.67"] },
  { label: "Fable", glbSrc: null, renderUrl: "/b.png", chips: ["$2.95"] },
] };
function setup(fail = false) {
  loaded.length = 0;
  const ctx = new Proxy({ drawImage, fillText, measureText: (s: string) => ({ width: s.length * 8 }), createLinearGradient: () => ({ addColorStop() {} }) }, { get: (o, k) => k in o ? o[k as keyof typeof o] : () => {} });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) => {
    if (kind !== "2d") throw new Error("PNG must not create WebGL");
    return ctx;
  }) as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(new Blob(["png"], { type: "image/png" })));
  vi.stubGlobal("Image", class {
    width = 1536; height = 1536; naturalWidth = 1536; naturalHeight = 1536;
    onload = () => {}; onerror = () => {};
    set src(value: string) { loaded.push(value); if (value === "/b.png") this.naturalWidth = 3072; queueMicrotask(() => fail ? this.onerror() : this.onload()); }
  });
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); drawImage.mockClear(); fillText.mockClear(); });
it("exports only the two full hero images, preserving order and cost labels without WebGL", async () => {
  setup();
  expect((await exportRenderComparison(spec)).type).toBe("image/png");
  expect(loaded).toEqual(["/a.png", "/b.png"]);
  expect(drawImage).toHaveBeenCalledTimes(2);
  for (const call of drawImage.mock.calls) {
    expect(call).toHaveLength(5); // destination only, never a cropped source rectangle
    expect(call[3] / call[4]).toBe(call[0].naturalWidth / call[0].naturalHeight);
  }
  expect(fillText.mock.calls.map(c => c[0]).join(" ")).toContain("$2.95");
  expect(fillText.mock.calls.map(c => c[0]).join(" ")).toContain("Final render");
});
it("fails clearly instead of exporting a blank panel when a hero is missing or unreadable", async () => {
  setup(true);
  await expect(exportRenderComparison(spec)).rejects.toThrow(/render/i);
  await expect(exportRenderComparison({ ...spec, panels: [{ ...spec.panels[0], renderUrl: null }, spec.panels[1]] })).rejects.toThrow(/render/i);
});
