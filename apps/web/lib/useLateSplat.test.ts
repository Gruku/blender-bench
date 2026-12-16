// User intent: a run page left open learns when its splat lands, politely (backoff, paused in a hidden tab, gives up),
// and only reports it; switching the view is the user's call.
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { LATE_SPLAT_POLL_MS, splatIsReady, useLateSplat } from "./useLateSplat";

afterEach(() => vi.restoreAllMocks());

describe("splatIsReady", () => {
  it("HEADs the LOD entry and says yes only for an ok answer", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true });
    expect(await splatIsReady("/api/splat/run/", f as unknown as typeof fetch)).toBe(true);
    expect(f).toHaveBeenCalledWith("/api/splat/run/lod/lod-meta.json", { method: "HEAD", cache: "no-store" });
    expect(await splatIsReady("/api/splat/run", (async () => ({ ok: false })) as unknown as typeof fetch)).toBe(false);
    expect(await splatIsReady("/x", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBe(false);
  });
});

describe("useLateSplat", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("watches nothing without a route base", () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const { result } = renderHook(() => useLateSplat(null));
    act(() => { vi.advanceTimersByTime(10 * 60_000); });
    expect(result.current).toBe(false);
    expect(f).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("polls with backoff until the splat appears, then stops", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: ++calls >= 3 })));
    const { result } = renderHook(() => useLateSplat("/api/splat/run"));
    expect(result.current).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(LATE_SPLAT_POLL_MS[0]); });
    expect(calls).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(LATE_SPLAT_POLL_MS[1] + LATE_SPLAT_POLL_MS[2]); });
    expect(calls).toBe(3);
    expect(result.current).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(calls).toBe(3);
    vi.unstubAllGlobals();
  });

  it("gives up after the last delay", async () => {
    const f = vi.fn(async () => ({ ok: false }));
    vi.stubGlobal("fetch", f);
    const { result } = renderHook(() => useLateSplat("/api/splat/run"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60_000); });
    expect(f).toHaveBeenCalledTimes(LATE_SPLAT_POLL_MS.length);
    expect(result.current).toBe(false);
    vi.unstubAllGlobals();
  });
});
