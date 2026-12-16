// @vitest-environment jsdom
// User intent: the 4D probe action shows the install note before the first run, queues the runner's splat-4d-probe
// job on one click, and shows the verdict with its numbers beside the button - no file-opening needed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ProbeInfo } from "@/lib/splat4dProbe";
import Splat4dProbe from "./Splat4dProbe";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const base: ProbeInfo = {
  run_id: "r1", eligible: true, missing: [], tool: { status: "missing", on_demand: true },
  tool_note: { download_gb: "10-12", disk_gb: 20, minutes: "30-60", installs: "CUDA 12.8, MSVC build tools" },
};

function stub(getInfo: () => ProbeInfo | null, post?: (body: unknown) => Response) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes("api/jobs") && init?.method === "POST") return post ? post(JSON.parse(String(init.body))) : Response.json({ jobs: [{ id: "j1" }] });
    if (url.includes("api/splat4d-probe/")) {
      const info = getInfo();
      return info ? Response.json(info) : new Response("{}", { status: 404 });
    }
    return new Response("x", { status: 404 });
  }));
  return calls;
}

describe("Splat4dProbe", () => {
  it("renders nothing when the run is not on that runner", async () => {
    const calls = stub(() => null);
    const { container } = render(<Splat4dProbe run="r1" runnerId="arch" />);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(container.textContent).toBe("");
    expect(calls[0].url).toContain("bench_runner=arch");
  });

  it("names the first-run install and queues the probe through the runner", async () => {
    let info: ProbeInfo = base;
    const calls = stub(() => info);
    render(<Splat4dProbe run="r1" runnerId="arch" />);
    fireEvent.click(await screen.findByText("4D PROBE"));
    expect(await screen.findByText(/about 10-12 GB to download, 20 GB of disk, 30-60 min/)).toBeTruthy();
    info = { ...base, job: { id: "j1", status: "pending", position: 1 } };
    fireEvent.click(screen.getByText("RUN THE PROBE"));
    await waitFor(() => expect(screen.getAllByText(/PROBE QUEUED \(position 1\)/).length).toBeGreaterThan(0));
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(post.url).toContain("api/jobs");
    expect(JSON.parse(String(post.init!.body))).toEqual({ type: "splat-4d-probe", subject: { runs: ["r1"] }, params: {}, origin: "probe-4d" });
    expect((screen.getByText("PROBE IN PROGRESS") as HTMLButtonElement).disabled).toBe(true);
  });

  it("blocks the button and shows the administrator command when the runner lacks CUDA or the build tools", async () => {
    const command = 'powershell -NoProfile -ExecutionPolicy Bypass -File "install-ftgs-prereqs.ps1"';
    stub(() => ({ ...base, prereqs: { ok: false, missing: ["CUDA toolkit 12.8 or newer (nvcc)"], command } }));
    render(<Splat4dProbe run="r1" />);
    fireEvent.click(await screen.findByText("4D PROBE"));
    expect(await screen.findByText(command)).toBeTruthy();
    expect(screen.getByText(/one-time administrator setup/)).toBeTruthy();
    expect(screen.queryByText(/The first run installs the 4D trainer/)).toBeNull(); // the install note comes after the setup
    expect((screen.getByText("RUN THE PROBE") as HTMLButtonElement).disabled).toBe(true);
  });

  it("runs a finished probe again with force, so it does not answer up to date", async () => {
    const calls = stub(() => ({ ...base, tool: { status: "ok" }, summary: { verdict: "pass", ms_per_step: 200, vram_peak_mb: 4000, psnr_test: 20, psnr_blank: 10 } }));
    render(<Splat4dProbe run="r1" />);
    fireEvent.click(await screen.findByText("4D PROBE"));
    fireEvent.click(screen.getByText("RUN THE PROBE AGAIN"));
    await waitFor(() => expect(calls.some((c) => c.init?.method === "POST")).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.init?.method === "POST")!.init!.body)).params).toEqual({ force: true });
  });

  it("shows the verdict, its numbers and the compiler error of a failure", async () => {
    stub(() => ({
      ...base, tool: { status: "ok" },
      summary: { verdict: "fail", reasons: ["gsplat did not build"], failure: { stage: "env", kind: "gsplat-build", error: "cl.exe: fatal error C1083" } },
    }));
    render(<Splat4dProbe run="r1" />);
    expect(await screen.findByText("4D PROBE FAIL - env: gsplat-build")).toBeTruthy();
    fireEvent.click(screen.getByText("4D PROBE"));
    expect(screen.getByText("cl.exe: fatal error C1083")).toBeTruthy();
    expect(screen.queryByText(/first run installs/)).toBeNull();
  });

  it("explains a run that cannot be probed and keeps the button off", async () => {
    stub(() => ({ ...base, eligible: false, reason: "this run has no scene.blend" }));
    render(<Splat4dProbe run="r1" />);
    fireEvent.click(await screen.findByText("4D PROBE"));
    expect(await screen.findByText("this run has no scene.blend")).toBeTruthy();
    expect((screen.getByText("RUN THE PROBE") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a queue refusal from the runner", async () => {
    stub(() => base, () => Response.json({ error: "blender missing" }, { status: 409 }));
    render(<Splat4dProbe run="r1" />);
    fireEvent.click(await screen.findByText("4D PROBE"));
    fireEvent.click(screen.getByText("RUN THE PROBE"));
    expect(await screen.findByText("blender missing")).toBeTruthy();
  });
});
