// @vitest-environment jsdom
// User intent: the 4D splat action queues the runner's splat-4d job in one click, shows how far a running one is, and
// puts the finished 4D splat next to Blender with its scores - no file-opening needed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Full4dInfo } from "@/lib/splat4d";
import Splat4d from "./Splat4d";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const base: Full4dInfo = {
  run_id: "r1", eligible: true, missing: [], tool: { status: "ok" }, n_frames: 72,
  budget: { images: 2592, render_h: 0.91, train_h: 2.22, background_h: 0.9, eval_video_export_h: 0.15, total_h: 4.18, train_cap_h: 2.5 },
  probe: { verdict: "pass", ms_per_step: 132.3 },
};

function stub(getInfo: () => Full4dInfo | null) {
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("api/jobs") && init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return Response.json({ jobs: [{ id: "j1" }] }); }
    if (url.includes("api/splat4d/")) { const info = getInfo(); return info ? Response.json(info) : new Response("{}", { status: 404 }); }
    return new Response("x", { status: 404 });
  }));
  return posts;
}

describe("Splat4d viewOnly (Eval Lab action row)", () => {
  it("is hidden for a run without a 4D result, and has no queue button when shown", async () => {
    stub(() => base);
    const { container } = render(<Splat4d run="r1" runnerId="arch" viewOnly />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(container.textContent).toBe("");
    cleanup();
    stub(() => ({ ...base, summary: { verdict: "done" } as Full4dInfo["summary"] }));
    render(<Splat4d run="r1" runnerId="arch" viewOnly />);
    fireEvent.click(await screen.findByText("4D"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.queryByText(/MAKE (THE 4D SPLAT|IT AGAIN)/)).toBeNull();
  });
});

describe("Splat4d", () => {
  it("renders nothing when the runner does not know the run", async () => {
    stub(() => null);
    const { container } = render(<Splat4d run="r1" runnerId="arch" />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("states the cost and queues the job", async () => {
    let info: Full4dInfo = base;
    const posts = stub(() => info);
    render(<Splat4d run="r1" runnerId="arch" />);
    fireEvent.click(await screen.findByText("4D SPLAT"));
    expect(screen.getByText(/About 4.2 GPU-hours on this runner for 72 frames/)).toBeTruthy();
    expect(screen.getByText(/4D probe on this run: PASS, 132 ms\/step/)).toBeTruthy();
    info = { ...base, job: { id: "j1", status: "pending", position: 1 } };
    fireEvent.click(screen.getByText("MAKE THE 4D SPLAT"));
    await waitFor(() => expect(posts).toEqual([{ type: "splat-4d", subject: { runs: ["r1"] }, params: {}, origin: "splat-4d" }]));
    expect((await screen.findAllByText(/4D SPLAT QUEUED \(position 1\)/)).length).toBeGreaterThan(0);
    expect((screen.getByText("4D SPLAT IN PROGRESS") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a running job's stages, step and time left", async () => {
    stub(() => ({ ...base, job: { id: "j1", status: "running", progress: { stage: "train", pct: 0.5, eta_s: 5400,
      stages: [{ name: "render", state: "done" }, { name: "train", state: "running" }], train: { step: 12000, total: 25000, cap_s: 9000 } } } }));
    render(<Splat4d run="r1" />);
    fireEvent.click(await screen.findByText("4D SPLAT"));
    expect(screen.getByText(/Training step 12,000 of 25,000 \(stops at 2 h 30 min of training at the latest\)/)).toBeTruthy();
    expect(screen.getByText(/About 1 h 30 min left in all/)).toBeTruthy();
  });

  it("still shows the eval video of a model that lost to an empty frame, with the reason", async () => {
    stub(() => ({ ...base, files: { orbit_video: "runs/r1/splat4d/video/orbit_compare.mp4" }, frames: [{ frame: 1, orbit: 23.9 }],
      summary: { verdict: "fail", fps: 24, videos: { orbit: "video/orbit_compare.mp4" }, psnr: { orbit: 23.9 }, psnr_blank: { orbit: 23.91 },
        failure: { stage: "eval", kind: "no-better-than-blank", error: "the 4D render is no better than an empty frame" } } }));
    render(<Splat4d run="r1" />);
    fireEvent.click(await screen.findByText("4D SPLAT"));
    expect(document.querySelector("video")).toBeTruthy();
    expect(screen.getAllByText(/4D SPLAT FAILED - eval: no-better-than-blank/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Static background: not made/)).toBeTruthy();
  });

  it("re-queues a failed 4D splat without force, so the kept render is reused", async () => {
    const posts = stub(() => ({ ...base, summary: { verdict: "fail", failure: { stage: "eval", kind: "no-better-than-blank", error: "x" } } }));
    render(<Splat4d run="r1" />);
    fireEvent.click(await screen.findByText("4D SPLAT"));
    fireEvent.click(screen.getByText("MAKE IT AGAIN"));
    await waitFor(() => expect(posts).toEqual([{ type: "splat-4d", subject: { runs: ["r1"] }, params: {}, origin: "splat-4d" }]));
  });

  it("puts the finished 4D splat next to Blender, switches camera and seeks to a weak frame", async () => {
    stub(() => ({ ...base,
      files: { orbit_video: "runs/r1/splat4d/video/orbit_compare.mp4", hero_video: "runs/r1/splat4d/video/hero_compare.mp4" },
      frames: [{ frame: 40, orbit: 31, hero: 25 }, { frame: 41, orbit: 27.5, hero: 26 }],
      summary: { verdict: "done", fps: 24, psnr: { orbit: 30.2, hero: 25.5 }, psnr_blank: { orbit: 25.8 }, warnings: [],
        web: { ok: true, bytes: 21_000_000, count: 600000 }, background: { ok: true, splats: 2000000 } } }));
    render(<Splat4d run="r1" runnerId="arch" />);
    fireEvent.click(await screen.findByText("4D SPLAT"));
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toContain("runs/r1/splat4d/video/orbit_compare.mp4");
    expect(video.getAttribute("src")).toContain("bench_runner=arch");
    expect(screen.getByText(/PSNR vs Blender, held-out orbit: 30.2 dB \(an empty frame scores 25.8\)/)).toBeTruthy();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    fireEvent.click(screen.getByText(/FRAME 41/));
    expect(video.currentTime).toBeCloseTo(1.5 / 24);
    expect(pause).toHaveBeenCalled();
    fireEvent.click(screen.getByText("RUN CAMERA"));
    expect((document.querySelector("video") as HTMLVideoElement).getAttribute("src")).toContain("hero_compare.mp4");
    expect(screen.getByText("RUN CAMERA").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("MAKE IT AGAIN")).toBeTruthy();
  });
});
