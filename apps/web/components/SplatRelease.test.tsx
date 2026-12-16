// @vitest-environment jsdom
// User intent: the PROCESS control picks a runner that can actually run splat, sends only the runs the scope
// names (capped, skipping what is in flight), uses the dev write header, and shows per-run seeding/queued/failed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SplatRelease from "./SplatRelease";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const stages = (over: Partial<Record<"views" | "trained" | "lod" | "published", boolean>> = {}) => ({ views: false, trained: false, lod: false, published: false, ...over });
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, task: "t", slug: "s", stages: stages(), reached: null, hasScene: true, hasBlend: true, lodBytes: null, ...over,
});
const runner = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, reachable: true, splat_capable: true, hostname: id.toUpperCase(), jobs: { running: 0, pending: 0, failed: 0, done: 0 }, ...over,
});
const feed = (runs: unknown[], runners: unknown[], control = { active: false }) => ({
  generated_at: "2026-11-23T12:00:00Z", title: "Splats release",
  totals: { eligible: runs.length, withScene: runs.length, byStage: { views: 0, trained: 0, lod: 0, published: 0 }, running: 0, pending: 0, failed: 0, seeding: 0 },
  runs, runners, control, workstreams: [], checks: [],
});

function stub(data: unknown) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "POST") return new Response(JSON.stringify({ accepted: ["x"], already: [], rejected: [] }), { status: 200 });
    return new Response(JSON.stringify(data), { status: 200 });
  }));
  return calls;
}

describe("<SplatRelease /> PROCESS control", () => {
  it("defaults to the reachable splat-capable runner, skips in-flight runs, and posts with the dev header", async () => {
    const runs = [
      row("a__1"), row("a__2", { job: { id: "j", state: "running" } }), row("a__3", { stages: stages({ lod: true }), reached: "lod" }),
      row("a__4"), row("a__5", { hasBlend: false }), row("a__6"),
    ];
    const calls = stub(feed(runs, [runner("down", { reachable: false }), runner("arch"), runner("other")]));
    render(<SplatRelease />);
    const button = await screen.findByRole("button", { name: /PROCESS 3 RUNS/ });
    expect(screen.getByRole("button", { name: /^ARCH/ }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("button", { name: /DOWN/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.init?.method === "POST")).toBe(true));
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(post.url).toBe("/api/dev/splat-process");
    expect((post.init?.headers as Record<string, string>)["x-bench-dev"]).toBe("1");
    expect(JSON.parse(String(post.init?.body))).toEqual({ runner_id: "arch", run_ids: ["a__1", "a__4", "a__6"] });
  });

  it("limits 'next not started' to the chosen count", async () => {
    const runs = Array.from({ length: 30 }, (_, i) => row(`b__${i}`));
    stub(feed(runs, [runner("arch")]));
    render(<SplatRelease />);
    await screen.findByRole("button", { name: /PROCESS 10 RUNS/ }); // default N = 10
    fireEvent.click(screen.getByRole("button", { name: "25" }));
    expect(screen.getByRole("button", { name: /PROCESS 25 RUNS/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /FILTERED ROWS/ }));
    expect(screen.getByRole("button", { name: /PROCESS 30 RUNS/ })).toBeTruthy(); // all filtered rows, under the 50 cap
  });

  it("is disabled with a notice when no runner reports the splat capability", async () => {
    stub(feed([row("c__1")], [runner("arch", { splat_capable: false })]));
    render(<SplatRelease />);
    expect(await screen.findByText(/No reachable runner reports the splat capability/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /PROCESS 1 RUN/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows seeding progress, queued and failed states per run", async () => {
    const runs = [
      row("d__1", { control: { run_id: "d__1", runner_id: "arch", state: "seeding", bytes_done: 50, bytes_total: 200 } }),
      row("d__2", { control: { run_id: "d__2", runner_id: "arch", state: "queued" } }),
      row("d__3", { control: { run_id: "d__3", runner_id: "arch", state: "failed", detail: "seed needs LAN: LAN unreachable from this PC" } }),
      row("d__4", { job: { id: "j", state: "running", runner: "ARCH" } }),
    ];
    stub(feed(runs, [runner("arch")], { active: true }));
    render(<SplatRelease />);
    expect(await screen.findByText("SEEDING 25%")).toBeTruthy();
    expect(screen.getByText("QUEUED")).toBeTruthy();
    expect(screen.getAllByText("FAILED").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/seed needs LAN/).length).toBeGreaterThan(0);
    expect(screen.getByText("RUNNING @ ARCH")).toBeTruthy();
  });

  it("shows a blank-hero run as BLANK (SKIPPED) and keeps it out of NOT STARTED", async () => {
    const blank = row("e__1", { statusStage: "blank" });
    stub(feed([blank, row("e__2")], [runner("arch")]));
    render(<SplatRelease />);
    expect((await screen.findAllByText("BLANK (SKIPPED)")).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /^NOT STARTED \(1\)/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /PROCESS 1 RUN$/ })).toBeTruthy();
  });
});
