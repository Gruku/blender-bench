// User intent: DOWNLOAD HTML must show that it is working, save the file when ready, and say plainly when it cannot.
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SplatShare from "./SplatShare";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const base = { run_id: "r", filename: "t__m__r1.html" };

let calls: { url: string; method: string }[] = [];
let script: (url: string, method: string) => Response;

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    return script(url, method);
  }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SplatShare", () => {
  it("packs in the background, shows progress, then saves the file and offers it again", async () => {
    let polls = 0;
    script = (_url, method) => {
      if (method === "GET" && polls === 0 && calls.length === 1) return json({ ...base, state: "none" });
      if (method === "POST") return json({ ...base, state: "packing", messages: ["r: building level 1 (250 splats)"] }, 202);
      polls += 1;
      return polls < 2 ? json({ ...base, state: "packing", messages: ["r: building level 1 (250 splats)"], seconds: 3 }) : json({ ...base, state: "ready", bytes: 5_000_000, level: 1, splats: 250 });
    };
    render(<SplatShare run="r" runnerId="renderbox" buttonClassName="bl-btn" />);
    fireEvent.click(screen.getByRole("button", { name: "DOWNLOAD HTML" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button").textContent).toBe("PACKING HTML…");
    expect(screen.getByRole("status").textContent).toContain("building level 1");
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(calls[0]).toEqual({ url: "/api/dev/runner/api/runs/r/splat-html?bench_runner=renderbox", method: "GET" }); // asks the runner first
    expect(calls[1]).toEqual({ url: "/api/dev/runner/api/runs/r/splat-html?bench_runner=renderbox", method: "POST" });
    expect(screen.getByRole("button", { name: "DOWNLOAD HTML" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Ready · 5.0 MB · LOD 1 · 250 splats");
    expect((screen.getByText("SAVE AGAIN") as HTMLAnchorElement).getAttribute("href")).toBe("/api/dev/runner/api/runs/r/splat-html/file?bench_runner=renderbox");
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
  });

  it("saves at once when the console already has the page", async () => {
    script = () => json({ ...base, state: "ready", cached: true, bytes: 1_000_000, level: 0, splats: 9 });
    render(<SplatShare run="r" runnerId={null} />);
    fireEvent.click(screen.getByRole("button"));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]); // no polling: it was already packed
  });

  it("shows the console's reason when the splat is missing or the tool is not installed", async () => {
    script = () => json({ error: "splat-transform is not installed (scripts/install-runner-tools.ps1)", code: "tool-missing" }, 503);
    render(<SplatShare run="r" runnerId="a" />);
    fireEvent.click(screen.getByRole("button"));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByRole("alert").textContent).toContain("splat-transform is not installed");
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(false); // can retry
  });

  it("asks every registered runner when none is given, and says so when none holds the run", async () => {
    script = (url) => (url.includes("runner-connection") ? json({ runners: [{ id: "a", name: "A" }, { id: "b", name: "B" }] }) : json({ error: "unknown run: r" }, 404));
    render(<SplatShare run="r" />);
    fireEvent.click(screen.getByRole("button"));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(calls.filter((c) => c.url.includes("splat-html"))).toHaveLength(2);
    expect(screen.getByRole("alert").textContent).toContain("No registered runner holds this run");
  });
});
