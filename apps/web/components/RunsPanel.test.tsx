// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunsPanel } from "./RunsPanel";
import type { CoverageCell, UnifiedRun, UnifiedRunsPayload } from "./RunsPanel";

function payload(over: Partial<UnifiedRunsPayload> = {}): UnifiedRunsPayload {
  return {
    runs: [],
    coverage: [],
    target: 3,
    runnerReachable: true,
    notice: null,
    ...over,
  };
}

function run(over: Partial<UnifiedRun> = {}): UnifiedRun {
  return {
    id: "cabin-pond__claude-sonnet-5-raw__r1__20260101-000000",
    origin: "local",
    task: "cabin-pond",
    contestant: "raw/claude-sonnet-5",
    mode: "full",
    status: "ok",
    coverageKey: "k1",
    drift: {
      overall: "green",
      axes: {
        task: { state: "current", ran: "v3", latest: "v3" },
        system: { state: "current", ran: "v8", latest: "v8" },
        harness: { state: "current", ran: "raw-v3", latest: "raw-v3" },
        blocks: { state: "current", ran: "", latest: "" },
        category: { state: "current", ran: null, latest: null },
      },
    },
    ...over,
  };
}

const cell = (over: Partial<CoverageCell> = {}): CoverageCell => ({
  key: "k1",
  task: "cabin-pond",
  contestant: "raw/claude-sonnet-5",
  mode: "full",
  ok: 1,
  total: 1,
  target: 3,
  under: true,
  ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const resolveWith = (body: UnifiedRunsPayload) =>
  fetchMock.mockResolvedValue({ ok: true, json: async () => body } as Response);

describe("RunsPanel", () => {
  it("marks each run with the runner it ran on and honours the page's RUNNER filter", async () => {
    resolveWith(payload({ runs: [
      run({ id: "a__x__r1__20260101-000000", ranOn: "renderbox-hub" }),
      run({ id: "b__x__r1__20260101-000000", ranOn: "local" }),
    ] }));
    const labelFor = (key: string) => (key === "local" ? "Local" : "Renderbox");
    const { rerender } = render(<RunsPanel labelFor={labelFor} />);
    const rowA = (await screen.findByText("a__x__r1__20260101-000000")).closest("tr") as HTMLElement;
    expect(within(rowA).getByTitle("Ran on Renderbox").textContent).toBe("Renderbox");
    rerender(<RunsPanel labelFor={labelFor} runnerFilter="local" />);
    await waitFor(() => expect(screen.queryByText("a__x__r1__20260101-000000")).toBeNull());
    expect(screen.getByText("b__x__r1__20260101-000000")).toBeTruthy();
    expect(screen.getByText(/1 OF 2 RUNS/)).toBeTruthy();
  });

  it("lists a run from the merged payload", async () => {
    resolveWith(payload({ runs: [run()], coverage: [cell()] }));

    render(<RunsPanel />);

    expect(await screen.findByText("cabin-pond")).toBeTruthy();
    expect(screen.getByText("raw/claude-sonnet-5")).toBeTruthy();
  });

  it("shows a visible loading state while the listing is in flight", async () => {
    let release: (value: unknown) => void = () => {};
    fetchMock.mockImplementation((url: string) =>
      String(url).includes("/api/dev/runs-unified")
        ? new Promise((resolve) => { release = resolve; })
        : Promise.resolve({ ok: true, json: async () => ({}) } as Response));

    render(<RunsPanel />);

    expect(await screen.findByRole("button", { name: "LOADING…" })).toBeTruthy();
    release({ ok: true, json: async () => payload() });
    await waitFor(() => expect(screen.getByRole("button", { name: "REFRESH" })).toBeTruthy());
  });

  it("never asks the listing to download: the call is a plain read", async () => {
    resolveWith(payload());

    render(<RunsPanel />);
    await screen.findByRole("button", { name: "REFRESH" });

    const listing = fetchMock.mock.calls.map(([u]) => String(u)).find((u) => u.includes("/api/dev/runs-unified"));
    expect(listing).toBeDefined();
    expect(listing).not.toMatch(/autopull/);
  });

  it("shows the background sync strip and reloads when it installs a run", async () => {
    let synced = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/api/dev/run-sync")) {
        return {
          ok: true,
          json: async () => ({
            engine: "running",
            last_cycle_iso: null,
            runners: [{ id: "a", name: "Renderbox", via: "lan", why: "", queue: 0, current: null, last_error: null, conflicts: 0, synced }],
          }),
        } as Response;
      }
      return { ok: true, json: async () => payload() } as Response;
    });

    render(<RunsPanel />);

    expect(await screen.findByText(/SYNC · Renderbox/)).toBeTruthy();
    const loads = () => fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/dev/runs-unified")).length;
    const before = loads();
    synced = 2;
    await waitFor(() => expect(loads()).toBeGreaterThan(before), { timeout: 6000 });
  }, 10000);

  it("renders the unreachable-runner notice and still shows local runs", async () => {
    resolveWith(
      payload({
        runs: [run()],
        coverage: [cell()],
        runnerReachable: false,
        notice: "Runner unreachable at http://runner-pc:8765 — showing local runs only.",
      }),
    );

    render(<RunsPanel />);

    expect(await screen.findByText(/runner unreachable at http:\/\/runner-pc:8765/i)).toBeTruthy();
    expect(screen.getByText("cabin-pond")).toBeTruthy();
  });

  it("marks a remote-only run and shows no drift for it", async () => {
    resolveWith(
      payload({
        runs: [run({ origin: "remote-only", status: "model_error", drift: null })],
        coverage: [cell({ ok: 0 })],
      }),
    );

    render(<RunsPanel />);

    expect(await screen.findByText("REMOTE-ONLY")).toBeTruthy();
    expect(screen.getByText("model_error")).toBeTruthy();
  });

  it("shows a green tick only once a cell reaches the target", async () => {
    resolveWith(
      payload({
        runs: [run()],
        coverage: [cell({ ok: 3, total: 3, under: false })],
      }),
    );

    render(<RunsPanel />);

    expect(await screen.findByTitle(/3 of 3/i)).toBeTruthy();
    expect(screen.getByText("✓")).toBeTruthy();
  });

  it("shows no tick while a cell is under the target", async () => {
    resolveWith(payload({ runs: [run()], coverage: [cell({ ok: 1, under: true })] }));

    render(<RunsPanel />);

    await screen.findByText("cabin-pond");
    expect(screen.queryByText("✓")).toBeNull();
  });

  it("does not present an unknown run as success", async () => {
    // The honesty rule: a run that never recorded its versions is a gap, not a pass.
    resolveWith(
      payload({
        runs: [
          run({
            drift: {
              overall: "unknown",
              axes: {
                task: { state: "unknown", ran: null, latest: "v3" },
                system: { state: "unknown", ran: null, latest: "v8" },
                harness: { state: "unknown", ran: null, latest: "raw-v3" },
                blocks: { state: "unknown", ran: null, latest: "" },
                category: { state: "current", ran: null, latest: null },
              },
            },
          }),
        ],
        coverage: [cell()],
      }),
    );

    render(<RunsPanel />);

    const badge = await screen.findByText("UNKNOWN");
    expect(badge.className).not.toMatch(/driftGreen/);
  });

  it("expands a run to show each drift axis with what it ran and what is latest", async () => {
    resolveWith(
      payload({
        runs: [
          run({
            drift: {
              overall: "stale",
              axes: {
                task: { state: "current", ran: "v3", latest: "v3" },
                system: { state: "stale", ran: "v7", latest: "v8" },
                harness: { state: "stale", ran: "raw-v2", latest: "raw-v3" },
                blocks: { state: "current", ran: "", latest: "" },
                category: { state: "current", ran: null, latest: null },
              },
            },
          }),
        ],
        coverage: [cell()],
      }),
    );

    render(<RunsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /STALE/ }));

    const axes = screen.getByTestId("drift-axes");
    expect(within(axes).getByText("system")).toBeTruthy();
    expect(within(axes).getByText(/v7/)).toBeTruthy();
    expect(within(axes).getByText(/v8/)).toBeTruthy();
  });

  it("requests a new target when N changes", async () => {
    resolveWith(payload());

    render(<RunsPanel />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText(/target/i), { target: { value: "5" } });

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("n=5"))).toBe(true),
    );
  });

  it("ignores a stale response that lands after a newer one", async () => {
    // Typing "12" fires n=1 then n=12. The n=1 request does the slow auto-pull,
    // so it can land LAST and win — leaving the input reading 12 while every
    // cell renders 1/1 and looks fully covered. Silently wrong on the exact
    // question this panel answers.
    const deferred: Array<(value: unknown) => void> = [];
    fetchMock.mockImplementation((url: string) =>
      // the sync strip's own poll is not part of this race
      String(url).includes("/api/dev/run-sync")
        ? Promise.resolve({ ok: false, json: async () => ({}) } as Response)
        : new Promise((resolve) => { deferred.push(resolve); }),
    );

    render(<RunsPanel />);
    await waitFor(() => expect(deferred).toHaveLength(1)); // initial n=3

    fireEvent.change(screen.getByLabelText(/target/i), { target: { value: "1" } });
    await waitFor(() => expect(deferred).toHaveLength(2));
    fireEvent.change(screen.getByLabelText(/target/i), { target: { value: "12" } });
    await waitFor(() => expect(deferred).toHaveLength(3));

    // Newest (n=12) settles first, then the stale n=1 arrives late.
    deferred[2]({ ok: true, json: async () => payload({ target: 12, runs: [run()], coverage: [cell({ target: 12 })] }) });
    await screen.findByText("cabin-pond");
    deferred[1]({ ok: true, json: async () => payload({ target: 1, runs: [run()], coverage: [cell({ ok: 1, target: 1, under: false })] }) });

    // The stale n=1 result must not repaint the table as covered.
    await waitFor(() => expect(screen.queryByText("✓")).toBeNull());
    expect(screen.getByTitle(/1 of 12/)).toBeTruthy();
  });

  it("surfaces a failed load instead of rendering an empty table", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: "boom" }) } as Response);

    render(<RunsPanel />);

    expect(await screen.findByText(/boom/i)).toBeTruthy();
  });
});
