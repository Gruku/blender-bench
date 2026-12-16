// @vitest-environment jsdom
// User intent: every content, code and update state the fleet strip can show reads correctly, PUBLISH is
// a deliberate confirmed click that sends the dev header, and a growing sync counter refreshes Models.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FleetStatus, RunnerFleetStatus } from "@/lib/contentSyncTypes";
import { RunnerFleetStrip, codeText, contentText, updateText } from "./RunnerFleetStrip";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const runner = (over: Partial<RunnerFleetStatus["content"]> = {}, code: Partial<RunnerFleetStatus["code"]> = {}): RunnerFleetStatus => ({
  id: "arch", name: "Renderbox", online: true,
  content: { state: "in_sync", local_hash: "a1b2c3d4e5f6", remote_hash: "a1b2c3d4e5f6", files: 93, diff: null, last_sync_iso: null, last_result: null, last_error: null, next_retry_iso: null, ...over },
  code: { package_revision: "6af314f" + "0".repeat(33), package_dirty: false, relation: { kind: "current", non_code_behind: 0 }, agent_version: "0.3.1", update: "none", queue: null, ...code },
});

const fleet = (over: Partial<FleetStatus> = {}, r: RunnerFleetStatus = runner()): FleetStatus => ({
  engine: "running", engine_why: null, local: { hash: "a1b2c3d4e5f6", files: 93, changed_iso: null },
  master: { revision: "38dc448" + "0".repeat(33), cargo_version: "0.3.1" },
  hub: { package_revision: "1111111" + "0".repeat(33), version: "0.3.1", relation: { kind: "behind", commits: 1, areas: ["harness"] }, publish_available: true, cargo_bump_warning: null },
  runners: [r], content_synced_total: 0, ...over,
});

const okPublish = { state: "idle", dry_run: false, exit_code: null, log_tail: [], preflight: { ok: true, reasons: [] } };

function stubFetch(getFleet: () => FleetStatus, publish: unknown = okPublish) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let started = false;
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("/api/dev/runner-content-sync")) return Response.json(getFleet());
    if (url === "/api/dev/runner-publish") {
      if ((init?.method ?? "GET") === "POST") { started = true; return Response.json({ started: true, state: "running", log_tail: ["start"], dry_run: false, exit_code: null }, { status: 202 }); }
      if (started) return Response.json({ ...okPublish, state: "running", log_tail: ["start"] });
      return Response.json(publish);
    }
    return new Response("x", { status: 404 });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

describe("state text", () => {
  const now = Date.parse("2026-11-22T10:00:00Z");
  it("content states", () => {
    expect(contentText(runner(), now)).toBe("✓ IN SYNC · a1b2c3d4 · 93 files");
    expect(contentText(runner({ state: "stale", diff: { added: ["tasks/n.md"], changed: ["harness/contestants.yaml"], removed: [], total: 2, truncated: false } }), now))
      .toBe("STALE · 1 changed, 1 added · harness/contestants.yaml, tasks/n.md");
    expect(contentText(runner({ state: "syncing" }), now)).toBe("SYNCING…");
    expect(contentText(runner({ state: "failed", last_error: "refused (400)", next_retry_iso: "2026-11-22T10:00:40Z" }), now)).toBe("FAILED · refused (400) · retry 40s");
    expect(contentText(runner({ state: "offline" }), now)).toBe("OFFLINE · syncs on reconnect");
    expect(contentText(runner({ state: "unknown" }), now)).toBe("UNKNOWN");
  });
  it("code states", () => {
    expect(codeText(runner())).toBe("package 6af314f · current");
    expect(codeText(runner({}, { relation: { kind: "behind", commits: 3, areas: ["harness", "console"] } }))).toBe("package 6af314f · 3 code commits behind master (harness, console)");
    expect(codeText(runner({}, { relation: { kind: "ahead", commits: 2 } }))).toContain("ahead of master by 2 (published from a branch)");
    expect(codeText(runner({}, { relation: { kind: "diverged", behind: 1, ahead: 2, areas: [] } }))).toContain("diverged");
    expect(codeText(runner({}, { package_dirty: true }))).toContain("dirty build");
    expect(codeText(runner({}, { package_revision: null, relation: { kind: "unknown" } }))).toBe("unknown: runner predates revision reporting; PUBLISH fixes this");
  });
  it("update states", () => {
    expect(updateText(runner({}, { update: "pending" }))).toBe("update pending · applies on next check");
    expect(updateText(runner({}, { update: "waiting_idle", queue: { running: 1, pending: 4 } }))).toBe("update waiting for idle queue (1 running, 4 pending)");
    expect(updateText(runner({}, { update: "applying" }))).toBe("update applying…");
    expect(updateText(runner({}, { update: "console_down" }))).toBe("console down");
  });
});

describe("RunnerFleetStrip", () => {
  it("renders rows and the hub line from the poll", async () => {
    stubFetch(() => fleet());
    render(<RunnerFleetStrip />);
    expect(await screen.findByText("Renderbox")).toBeTruthy();
    expect(screen.getByText(/IN SYNC/)).toBeTruthy();
    expect(screen.getByText(/1 code commit behind master \(harness\) · master 38dc448/)).toBeTruthy();
  });

  it("renders nothing when the engine is off", async () => {
    stubFetch(() => fleet({ engine: "off" }));
    const { container } = render(<RunnerFleetStrip />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("disables PUBLISH and shows the reasons", async () => {
    stubFetch(() => fleet(), { ...okPublish, preflight: { ok: false, reasons: ["primary checkout is on feature/x; publish-runner ships HEAD"] } });
    render(<RunnerFleetStrip />);
    const btn = (await screen.findByText("PUBLISH")) as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(true));
    expect(await screen.findByText(/primary checkout is on feature\/x/)).toBeTruthy();
  });

  it("confirming PUBLISH POSTs with the dev header; cancelling posts nothing", async () => {
    const calls = stubFetch(() => fleet());
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<RunnerFleetStrip />);
    const btn = (await screen.findByText("PUBLISH")) as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(false));
    fireEvent.click(btn);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toContain("38dc448");
    expect(confirm.mock.calls[0][0]).toContain("package-only");
    expect(calls.filter((c) => c.init?.method === "POST")).toHaveLength(0);

    confirm.mockReturnValue(true);
    fireEvent.click(btn);
    await waitFor(() => expect(calls.some((c) => c.init?.method === "POST")).toBe(true));
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(post.url).toBe("/api/dev/runner-publish");
    expect((post.init!.headers as Record<string, string>)["x-bench-dev"]).toBe("1");
    expect(JSON.parse(String(post.init!.body))).toEqual({ dry_run: false });
    expect(await screen.findByLabelText("Publish log")).toBeTruthy();
    expect(screen.getByText("start")).toBeTruthy();
  });

  it("DRY RUN posts dry_run without a confirm", async () => {
    const calls = stubFetch(() => fleet());
    const confirm = vi.spyOn(window, "confirm");
    render(<RunnerFleetStrip />);
    const btn = (await screen.findByText("DRY RUN")) as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(false));
    fireEvent.click(btn);
    await waitFor(() => expect(calls.some((c) => c.init?.method === "POST")).toBe(true));
    expect(confirm).not.toHaveBeenCalled();
    expect(JSON.parse(String(calls.find((c) => c.init?.method === "POST")!.init!.body))).toEqual({ dry_run: true });
  });

  it("calls onContentSynced when the synced counter grows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let total = 3;
      stubFetch(() => fleet({ content_synced_total: total }));
      const onSynced = vi.fn();
      render(<RunnerFleetStrip onContentSynced={onSynced} />);
      await screen.findByText("Renderbox");
      expect(onSynced).not.toHaveBeenCalled();
      total = 4;
      await vi.advanceTimersByTimeAsync(3_100);
      await waitFor(() => expect(onSynced).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("tolerates junk responses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ nope: true })));
    const { container } = render(<RunnerFleetStrip />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });
});

describe("review fixes", () => {
  it("shows engine_why when the engine is off, and does not poll publish", async () => {
    const calls = stubFetch(() => fleet({ engine: "off", engine_why: "dev server runs from a worktree" }));
    render(<RunnerFleetStrip />);
    expect(await screen.findByText(/dev server runs from a worktree/)).toBeTruthy();
    expect(calls.some((c) => c.url === "/api/dev/runner-publish")).toBe(false);
  });

  it("IN SYNC rows show the last push counts", () => {
    const r = runner({ last_result: { written: ["tasks/a.md", "tasks/b.md"], deleted: ["tasks/old.md"] } });
    expect(contentText(r, 0)).toBe("✓ IN SYNC · a1b2c3d4 · 93 files · last push 2 written, 1 deleted");
  });

  it("calls onContentSynced when the counter changes downward too (engine restart)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let total = 9;
      stubFetch(() => fleet({ content_synced_total: total }));
      const onSynced = vi.fn();
      render(<RunnerFleetStrip onContentSynced={onSynced} />);
      await screen.findByText("Renderbox");
      total = 0;
      await vi.advanceTimersByTimeAsync(3_100);
      await waitFor(() => expect(onSynced).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the hub latest.json reason in the hub row", async () => {
    const f = fleet();
    f.hub!.latest_error = "hub latest.json unreachable";
    stubFetch(() => f);
    render(<RunnerFleetStrip />);
    expect(await screen.findByText("hub latest.json unreachable")).toBeTruthy();
  });
});
