// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { EMBED_HEIGHT_MESSAGE, EMBED_REQUEST_HEIGHT_MESSAGE } from "./embed";
import { embedReferrerHost, embedSessionHint, startHeightReporter } from "./embedClient";

afterEach(() => vi.restoreAllMocks());

/** A fake host window: records what the widget posts to its parent. */
function fakeWin(height: { v: number }) {
  const parent = { postMessage: vi.fn() };
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const queue: Array<() => void> = [];
  const flush = () => queue.splice(0).forEach((f) => f());
  const win = {
    parent,
    addEventListener: (t: string, cb: (e: unknown) => void) => listeners.set(t, [...(listeners.get(t) ?? []), cb]),
    removeEventListener: (t: string, cb: unknown) => listeners.set(t, (listeners.get(t) ?? []).filter((f) => f !== cb)),
    requestAnimationFrame: (cb: () => void) => { queue.push(cb); return queue.length; },
    cancelAnimationFrame: () => {},
  } as unknown as Window;
  const root = { getBoundingClientRect: () => ({ height: height.v }) } as unknown as HTMLElement;
  class RO {
    static last: RO;
    constructor(public cb: () => void) { RO.last = this; }
    observe() {}
    disconnect() {}
  }
  return { win, parent, root, RO, flush, emit: (t: string, e: unknown) => listeners.get(t)?.forEach((f) => f(e)) };
}

describe("startHeightReporter", () => {
  it("posts the height at once, on change, and not when nothing changed", () => {
    const h = { v: 640.4 };
    const { win, parent, root, RO, flush } = fakeWin(h);
    const stop = startHeightReporter(root, "bb1", win, RO as never);
    expect(parent.postMessage).toHaveBeenLastCalledWith({ type: EMBED_HEIGHT_MESSAGE, height: 641, id: "bb1" }, "*");
    RO.last.cb();
    flush();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    h.v = 900;
    RO.last.cb();
    RO.last.cb();
    flush();
    expect(parent.postMessage).toHaveBeenLastCalledWith({ type: EMBED_HEIGHT_MESSAGE, height: 900, id: "bb1" }, "*");
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
    stop();
  });
  it("answers a request-height message from its parent, ignores other senders", () => {
    const { win, parent, root, RO, emit } = fakeWin({ v: 500 });
    startHeightReporter(root, null, win, RO as never);
    parent.postMessage.mockClear();
    emit("message", { source: {}, data: { type: EMBED_REQUEST_HEIGHT_MESSAGE } });
    expect(parent.postMessage).not.toHaveBeenCalled();
    emit("message", { source: parent, data: { type: EMBED_REQUEST_HEIGHT_MESSAGE } });
    expect(parent.postMessage).toHaveBeenCalledWith({ type: EMBED_HEIGHT_MESSAGE, height: 500, id: null }, "*");
  });
  it("does nothing when the page is not in a frame", () => {
    const { root, RO } = fakeWin({ v: 1 });
    const top = { parent: null } as unknown as Window;
    top.parent = top;
    expect(() => startHeightReporter(root, null, top, RO as never)()).not.toThrow();
  });
});

describe("embedReferrerHost", () => {
  const winWith = (ancestors: string[] | undefined, referrer: string) =>
    ({ location: { ancestorOrigins: ancestors ? Object.assign([...ancestors], {}) : undefined }, document: { referrer } }) as unknown as Window;
  it("prefers the topmost ancestor, else the referrer, else nothing", () => {
    expect(embedReferrerHost(winWith(["https://mid.example", "https://top.example"], "https://ref.example/x"))).toBe("top.example");
    expect(embedReferrerHost(winWith(undefined, "https://ref.example/x"))).toBe("ref.example");
    expect(embedReferrerHost(winWith(undefined, ""))).toBeUndefined();
  });
});

describe("embedSessionHint", () => {
  it("is stable across calls through storage", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } as unknown as Storage;
    const a = embedSessionHint(storage);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(embedSessionHint(storage)).toBe(a);
  });
  it("still returns a stable id when storage throws (blocked)", () => {
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } } as unknown as Storage;
    const a = embedSessionHint(blocked);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(embedSessionHint(blocked)).toBe(a);
  });
});
