import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPoll } from "./poll";

function fakeDoc(state: "visible" | "hidden" = "visible") {
  const listeners = new Set<() => void>();
  return {
    visibilityState: state as DocumentVisibilityState,
    addEventListener: (_: string, fn: () => void) => { listeners.add(fn); },
    removeEventListener: (_: string, fn: () => void) => { listeners.delete(fn); },
    fire() { listeners.forEach((fn) => fn()); },
    listeners,
  };
}

describe("startPoll", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("never overlaps a call that is still running", async () => {
    const doc = fakeDoc();
    let release: () => void = () => {};
    const tick = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const stop = startPoll(tick, 1000, { doc: doc as never });
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3500);
    expect(tick).toHaveBeenCalledTimes(1); // still waiting on the first answer
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(2);
    stop();
  });

  it("pauses while the page is hidden and catches up when it is shown", async () => {
    const doc = fakeDoc("hidden");
    const tick = vi.fn(async () => {});
    const stop = startPoll(tick, 1000, { doc: doc as never });
    await vi.advanceTimersByTimeAsync(5000);
    expect(tick).not.toHaveBeenCalled();
    doc.visibilityState = "visible";
    doc.fire();
    expect(tick).toHaveBeenCalledTimes(1);
    stop();
    expect(doc.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("keeps polling after a failed call", async () => {
    const doc = fakeDoc();
    const tick = vi.fn(async () => { throw new Error("offline"); });
    const stop = startPoll(tick, 1000, { doc: doc as never, immediate: false });
    await vi.advanceTimersByTimeAsync(3000);
    expect(tick).toHaveBeenCalledTimes(3);
    stop();
  });
});
