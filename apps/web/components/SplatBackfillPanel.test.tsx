// @vitest-environment jsdom
// User intent: the operator switches passive splatting on per runner (after a confirm that says how much GPU time it
// is) and off again, sees the status line, and can look at / retry the skipped runs.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SplatBackfillPanel } from "./SplatBackfillPanel";
import type { BackfillStatus } from "@/lib/splatBackfill";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const st = (over: Partial<BackfillStatus> = {}): BackfillStatus => ({
  enabled: false, state: "off", making: null, finishing_after_off: false, reason: null, next_run: "run-1", remaining: 6,
  done_this_session: 0, done: [], skipped: [], skipped_count: 0, ...over,
});

function stub(initial: BackfillStatus) {
  let current = initial;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "POST") {
      const patch = JSON.parse(String(init.body));
      if (typeof patch.enabled === "boolean") current = st({ ...current, enabled: patch.enabled, state: patch.enabled ? "making" : "off", making: patch.enabled ? { job_id: "j1", run_id: "run-1", state: "running" } : null });
      if (patch.clear_skipped) current = { ...current, skipped: [], skipped_count: 0 };
    }
    return Response.json(current);
  }));
  return calls;
}

describe("SplatBackfillPanel", () => {
  it("renders nothing without runners", () => {
    const { container } = render(<SplatBackfillPanel runners={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it("confirms, switches on through the runner proxy and shows what is being made", async () => {
    const calls = stub(st());
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SplatBackfillPanel runners={[{ id: "renderbox", label: "Renderbox" }]} />);
    const button = await screen.findByRole("button", { name: /PASSIVE SPLATTING: OFF/ });
    await screen.findByText(/Off\. 6 runs could get a splat/);
    fireEvent.click(button);
    expect(confirm.mock.calls[0][0]).toContain("6 runs, about 4.0 h");
    expect(confirm.mock.calls[0][0]).toContain("Renderbox");
    await screen.findByRole("button", { name: /PASSIVE SPLATTING: ON/ });
    await screen.findByText(/Making the splat of run-1/);
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(post.url).toBe("/api/dev/runner/api/splat-backfill?bench_runner=renderbox");
    expect(JSON.parse(String(post.init!.body))).toEqual({ enabled: true });
    expect((post.init!.headers as Record<string, string>)["x-bench-dev"]).toBe("1");
  });

  it("does nothing when the confirm is declined", async () => {
    const calls = stub(st());
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<SplatBackfillPanel runners={[{ id: "renderbox", label: "Renderbox" }]} />);
    fireEvent.click(await screen.findByRole("button", { name: /PASSIVE SPLATTING: OFF/ }));
    expect(calls.some((c) => c.init?.method === "POST")).toBe(false);
  });

  it("switches off without asking and says the running one finishes", async () => {
    const calls = stub(st({ enabled: true, state: "making", making: { job_id: "j1", run_id: "run-1", state: "running" } }));
    const confirm = vi.spyOn(window, "confirm");
    render(<SplatBackfillPanel runners={[{ id: "renderbox", label: "Renderbox" }]} />);
    fireEvent.click(await screen.findByRole("button", { name: /PASSIVE SPLATTING: ON/ }));
    await waitFor(() => expect(calls.some((c) => c.init?.method === "POST")).toBe(true));
    expect(confirm).not.toHaveBeenCalled();
    await screen.findByRole("button", { name: /PASSIVE SPLATTING: OFF/ });
  });

  it("labels each runner when several are in the filter", async () => {
    stub(st());
    render(<SplatBackfillPanel runners={[{ id: "local", label: "Local" }, { id: "renderbox", label: "Renderbox" }]} />);
    expect(await screen.findAllByRole("button", { name: /PASSIVE SPLATTING: OFF/ })).toHaveLength(2);
    expect(screen.getByRole("button", { name: /^RENDERBOX: PASSIVE SPLATTING/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^LOCAL: PASSIVE SPLATTING/ })).toBeTruthy();
  });

  it("lists skipped runs and retries them", async () => {
    const calls = stub(st({ enabled: true, state: "waiting", reason: "Waiting for 1 other job in the queue to finish", skipped_count: 1, skipped: [{ run_id: "run-bad", reason: "brush crashed" }] }));
    render(<SplatBackfillPanel runners={[{ id: "renderbox", label: "Renderbox" }]} />);
    fireEvent.click(await screen.findByText(/SHOW 1 SKIPPED/));
    await screen.findByText("run-bad");
    expect(screen.getByText(/brush crashed/)).toBeTruthy();
    fireEvent.click(screen.getByText("TRY THEM AGAIN"));
    await waitFor(() => expect(JSON.parse(String(calls.find((c) => c.init?.method === "POST")!.init!.body))).toEqual({ clear_skipped: true }));
    await waitFor(() => expect(screen.queryByText("run-bad")).toBeNull());
  });

  it("offers to take this PC's runs on a remote runner only, asks first, and says what is happening", async () => {
    const row = { runner_id: "renderbox", enabled: false, state: "off", left: 252, sent: 0, sending: null, note: null };
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.startsWith("/api/dev/splat-feed")) return Response.json(st({ enabled: true, state: "waiting" }));
      if (init?.method === "POST") {
        posts.push({ body: JSON.parse(String(init.body)), headers: init.headers });
        return Response.json({ left: 252, runners: [{ ...row, enabled: true, state: "sending", sending: "run-9" }] });
      }
      return Response.json({ left: 252, runners: [row] });
    }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SplatBackfillPanel runners={[{ id: "local", label: "Local" }, { id: "renderbox", label: "Renderbox", remote: true }]} />);
    const button = await screen.findByRole("button", { name: "TAKE THIS PC'S RUNS: OFF" });
    expect(screen.getAllByRole("button", { name: /TAKE THIS PC'S RUNS/ })).toHaveLength(1);
    await screen.findByText(/252 runs on this PC have no splat/);
    fireEvent.click(button);
    expect(confirm.mock.calls[0][0]).toContain("252 finished runs");
    await screen.findByRole("button", { name: "TAKE THIS PC'S RUNS: ON" });
    await screen.findByText(/Sending run-9 to Renderbox/);
    expect(posts).toEqual([{ body: { runner_id: "renderbox", enabled: true }, headers: expect.objectContaining({ "x-bench-dev": "1" }) }]);
  });

  it("says when the runner cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ detail: "Not Found" }, { status: 404 })));
    render(<SplatBackfillPanel runners={[{ id: "old", label: "Old" }]} />);
    await screen.findByText(/does not have passive splatting yet/);
    expect((screen.getByRole("button", { name: /PASSIVE SPLATTING/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
