// User intent: two splat viewers on one page (the vote booth's A and B) must never share an app: every entity the
// engine creates is bound to its own viewer's PlayCanvas app (new pc.Entity(name) alone binds to whichever app ticked last).
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PC from "playcanvas";
import { startSplatEngine, type SplatEngineOptions } from "./splatEngine";
import type { SplatFrame } from "@/lib/splatView";

/** Anything not defined answers with a callable, chainable stand-in (never thenable, so await passes through). */
function stub(): unknown {
  const fn = function () {};
  const p: unknown = new Proxy(fn, {
    get: (_t, k) => (k === "then" ? undefined : k === Symbol.toPrimitive ? () => 0 : p),
    apply: () => p,
    construct: () => p as object,
    set: () => true,
  });
  return p;
}
const lenient = <T extends object>(o: T): T =>
  new Proxy(o, { get: (t, k, r) => (k in t ? Reflect.get(t, k, r) : k === "then" ? undefined : stub()), set: (t, k, v) => Reflect.set(t, k, v) });

type Made = { apps: object[]; entities: Array<{ name: string; app: unknown }> };
function fakePc(made: Made) {
  class AppBase {
    constructor() {
      const self = lenient(this);
      made.apps.push(self);
      return self;
    }
  }
  class Entity {
    constructor(name: string, app?: unknown) {
      made.entities.push({ name, app });
      return lenient(this);
    }
  }
  const base = { AppBase, Entity, DEVICETYPE_WEBGL2: "webgl2", createGraphicsDevice: async () => stub() };
  return new Proxy(base, {
    get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : k === "then" ? undefined : stub()),
  }) as unknown as typeof PC;
}

const frame: SplatFrame = { heroTarget: [0, 1, 0], center: [0, 1, 0], radius: 3, bounds: null, lodUp: "y", sceneCenter: null, sceneRadius: null, subjectMethod: null };
const options = (): SplatEngineOptions => ({
  urls: { lodMeta: "http://x/lod/lod-meta.json", lodBase: "http://x/lod/", sky: ["http://x/sky.webp"] },
  camera: null, frame, sizes: null, poster: true, reducedMotion: false,
  onFirst: () => {}, onReveal: () => {}, onProgress: () => {}, onError: () => {},
});

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("PerformanceObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
});
afterEach(() => vi.unstubAllGlobals());

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

describe("startSplatEngine: one app per viewer", () => {
  it("gives every entity of two concurrent viewers its own viewer's app", async () => {
    const made: Made = { apps: [], entities: [] };
    const pc = fakePc(made);
    const a = document.createElement("div");
    const b = document.createElement("div");
    document.body.append(a, b);
    const ca = startSplatEngine(pc, a, options());
    const cb = startSplatEngine(pc, b, options());
    await flush();
    expect(made.apps).toHaveLength(2);
    const camEntities = made.entities.filter((e) => e.name === "splat-camera");
    expect(camEntities).toHaveLength(2);
    // Never created without an app, and each viewer's camera is bound to a different app.
    for (const e of made.entities) expect(made.apps, e.name).toContain(e.app);
    expect(new Set(camEntities.map((e) => e.app)).size).toBe(2);
    ca.dispose();
    cb.dispose();
  });

  it("redraws in the same frame as a real resize, and leaves the canvas alone when the size is unchanged", async () => {
    let observed: () => void = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
    const made: Made = { apps: [], entities: [] };
    const mount = document.createElement("div");
    let height = 360;
    Object.defineProperties(mount, { clientWidth: { get: () => 390 }, clientHeight: { get: () => height } });
    const calls: string[] = [];
    const pc = fakePc(made);
    const AppBase = (pc as unknown as { AppBase: new () => object }).AppBase;
    Object.assign(AppBase.prototype, { resizeCanvas: () => calls.push("resize"), render: () => calls.push("render") });
    const c = startSplatEngine(pc, mount, options());
    await flush();
    expect(calls).toEqual(["resize"]); // first sizing: nothing is on screen yet
    observed();
    expect(calls).toEqual(["resize"]);
    height = 420;
    observed();
    expect(calls).toEqual(["resize", "resize", "render"]);
    c.dispose();
  });

  it("disposing before the async boot finishes creates nothing and does not throw", async () => {
    const made: Made = { apps: [], entities: [] };
    const c = startSplatEngine(fakePc(made), document.createElement("div"), options());
    c.dispose();
    await flush();
    expect(made.entities).toHaveLength(0);
  });
});
