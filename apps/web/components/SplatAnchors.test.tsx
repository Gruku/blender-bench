// @vitest-environment jsdom
// User intent: the operator marks the splat view that looks worst in one click (with an optional note), sees it listed,
// can go back to it or remove it, and the Increase fidelity dialog hears about every change.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SplatAnchors from "./SplatAnchors";
import { ANCHORS_EVENT, type Anchor, type CameraShot } from "@/lib/splatAnchors";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const SHOT: CameraShot = { pos: [0, 1.5, 4], quat: [0, 0, 0, 1], dist: 4, fovY: 50, aspect: 1.6 };

function stub(initial: Anchor[] = []) {
  let list = initial;
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    if (method === "POST") list = [...list, { id: `a${list.length + 1}`, ...JSON.parse(String(init?.body)) }];
    if (method === "DELETE") list = list.filter((a) => !url.includes(`/${a.id}?`) && !url.endsWith(`/${a.id}`));
    return Response.json({ anchors: list });
  }));
  return calls;
}

describe("SplatAnchors", () => {
  it("saves the current camera as a weak view with its note, lists it, and announces the change", async () => {
    const calls = stub();
    const heard: string[] = [];
    window.addEventListener(ANCHORS_EVENT, (e) => heard.push((e as CustomEvent).detail.anchors.length));
    render(<SplatAnchors run="corgi" runnerId="renderbox" getShot={() => SHOT} goTo={() => undefined} />);
    await waitFor(() => expect((screen.getByText("MARK WEAK VIEW") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText("Note for the marked view"), { target: { value: "back is blurry" } });
    fireEvent.click(screen.getByText("MARK WEAK VIEW"));
    await screen.findByText(/Saved as weak view 1/);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/api/dev/runner/api/splat-anchors/corgi?bench_runner=renderbox");
    const sent = JSON.parse(post.body!);
    expect(sent).toMatchObject({ note: "back is blurry", position: [0, -4, 1.5] }); // Blender world: glTF (0,1.5,4) = (0,-4,1.5)
    expect(sent.target[1]).toBeCloseTo(0); // looking down glTF -Z at the pivot 4 away: the origin
    expect(screen.getByText("1 MARKED")).toBeTruthy();
    expect(screen.getByText("back is blurry")).toBeTruthy(); // the list opened on its own
    expect((screen.getByLabelText("Note for the marked view") as HTMLInputElement).value).toBe("");
    expect(heard).toEqual([1]);
  });

  it("goes to a marked view and removes it", async () => {
    const calls = stub([{ id: "a1", position: [0, -4, 1.5], target: [0, 0, 1.5], fov_deg: 50, note: "back" }]);
    const goTo = vi.fn();
    render(<SplatAnchors run="corgi" runnerId={null} getShot={() => SHOT} goTo={goTo} />);
    fireEvent.click(await screen.findByText("1 MARKED"));
    fireEvent.click(screen.getByText("GO TO"));
    expect(goTo).toHaveBeenCalledTimes(1);
    expect(goTo.mock.calls[0][0].pos.toArray()).toEqual([0, 1.5, 4]);
    fireEvent.click(screen.getByText("REMOVE"));
    await screen.findByText("Removed.");
    expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/dev/runner/api/splat-anchors/corgi/a1")).toBe(true);
    expect(screen.getByText("0 MARKED")).toBeTruthy();
  });

  it("says so when the view is not ready or the runner refuses", async () => {
    stub();
    render(<SplatAnchors run="corgi" runnerId={null} getShot={() => null} goTo={() => undefined} />);
    await waitFor(() => expect((screen.getByText("MARK WEAK VIEW") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText("MARK WEAK VIEW"));
    expect(await screen.findByText("The view is not ready yet.")).toBeTruthy();
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => init?.method === "POST"
      ? Response.json({ error: "this run already has 12 marked views; remove one first" }, { status: 400 })
      : Response.json({ anchors: [] })));
    render(<SplatAnchors run="corgi" runnerId={null} getShot={() => SHOT} goTo={() => undefined} />);
    await waitFor(() => expect((screen.getByText("MARK WEAK VIEW") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText("MARK WEAK VIEW"));
    expect(await screen.findByText(/12 marked views/)).toBeTruthy();
  });

  it("shows an applied view as applied and re-arms it on request", async () => {
    const applied: Anchor = { id: "a1", position: [0, -4, 1.5], target: [0, 0, 1.5], fov_deg: 50, note: "back", applied_at: "2026-12-01T00:00:00+00:00" };
    let list = [applied];
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "POST") list = [{ ...applied, applied_at: undefined }];
      return Response.json({ anchors: list });
    }));
    render(<SplatAnchors run="corgi" runnerId={null} getShot={() => SHOT} goTo={() => undefined} />);
    fireEvent.click(await screen.findByText("0 MARKED · 1 APPLIED"));
    expect(screen.getByText(/applied/)).toBeTruthy();
    fireEvent.click(screen.getByText("RE-ARM"));
    await screen.findByText(/Armed again/);
    expect(calls).toContain("POST /api/dev/runner/api/splat-anchors/corgi/a1/rearm");
    expect(screen.getByText("1 MARKED")).toBeTruthy();
    expect(screen.queryByText("RE-ARM")).toBeNull();
  });
});
