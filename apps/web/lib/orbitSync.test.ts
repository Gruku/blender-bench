import { describe, it, expect, vi } from "vitest";
import { OrbitSync, type SyncableVideo } from "./orbitSync";

/** A scriptable stand-in for HTMLVideoElement: jsdom cannot decode/play media, so
 *  the readiness/drift state machine is exercised against these fakes. */
class FakeVideo implements SyncableVideo {
  currentTime = 0;
  paused = true;
  seeking = false;
  readyState = 0;
  playCount = 0;
  private listeners = new Map<string, Set<() => void>>();

  play() {
    this.paused = false;
    this.playCount += 1;
    this.listeners.get("play")?.forEach((cb) => cb());
  }
  pause() {
    this.paused = true;
  }
  addEventListener(type: string, cb: () => void) {
    (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(cb);
  }
  removeEventListener(type: string, cb: () => void) {
    this.listeners.get(type)?.delete(cb);
  }
  /** Simulate the browser buffering enough and firing the readiness event. */
  becomeReady(event: "loadeddata" | "canplaythrough" = "canplaythrough") {
    this.readyState = 4;
    this.listeners.get(event)?.forEach((cb) => cb());
  }
}

describe("OrbitSync without autoStart (embed, autoplay off)", () => {
  it("never plays or pauses videos on its own, so the user's play is respected", () => {
    const sync = new OrbitSync(() => 0 as unknown as ReturnType<typeof setInterval>, () => {}, false);
    const a = new FakeVideo();
    const b = new FakeVideo();
    sync.add(a);
    sync.add(b);
    a.becomeReady();
    b.becomeReady();
    expect(a.playCount + b.playCount).toBe(0);
    a.play();
    expect(a.paused).toBe(false);
  });
});

/** A sync with an inert scheduler so drift correction only runs when we call it. */
function makeSync() {
  return new OrbitSync(
    () => 0 as unknown as ReturnType<typeof setInterval>,
    () => {},
  );
}

describe("OrbitSync", () => {
  it("does not invoke native timers with the controller as their receiver", () => {
    const assertReceiver = function(this: unknown) {
      if (this instanceof OrbitSync) throw new TypeError("Illegal invocation");
      return 1;
    };
    vi.stubGlobal("setInterval", assertReceiver);
    vi.stubGlobal("clearInterval", assertReceiver);
    try {
      const sync = new OrbitSync(); const video = new FakeVideo();
      sync.add(video);
      expect(() => video.becomeReady()).not.toThrow();
      expect(() => sync.dispose()).not.toThrow();
    } finally { vi.unstubAllGlobals(); }
  });
  it("holds all videos until every registered one is ready, then starts them together", () => {
    const sync = makeSync();
    const a = new FakeVideo();
    const b = new FakeVideo();
    sync.add(a);
    sync.add(b);

    // Both paused at the start line; neither has been played yet.
    expect(sync.isStarted).toBe(false);
    expect(a.playCount).toBe(0);
    expect(b.playCount).toBe(0);

    // One ready is not enough — still gated.
    a.becomeReady();
    expect(sync.isStarted).toBe(false);
    expect(a.playCount).toBe(0);

    // Once the last one is ready, both start from frame 0 on the same pass.
    b.becomeReady();
    expect(sync.isStarted).toBe(true);
    expect(a.playCount).toBe(1);
    expect(b.playCount).toBe(1);
    expect(a.currentTime).toBe(0);
    expect(b.currentTime).toBe(0);
  });

  it("re-pauses a video whose autoplay fires before the other side is ready", () => {
    const sync = makeSync();
    const a = new FakeVideo();
    const b = new FakeVideo();
    sync.add(a);
    sync.add(b);

    // Browser autoplay kicks A alive before B is ready — the controller's play
    // listener parks it back at the start line so it can't run ahead.
    a.play();
    expect(a.paused).toBe(true);
    expect(sync.isStarted).toBe(false);
  });

  it("starts a lone video as soon as it is ready (no second side to wait for)", () => {
    const sync = makeSync();
    const solo = new FakeVideo();
    sync.add(solo);
    solo.becomeReady("loadeddata");
    expect(sync.isStarted).toBe(true);
    expect(solo.playCount).toBe(1);
  });

  it("snaps a drifted laggard forward to the furthest-ahead playing video", () => {
    const sync = makeSync();
    const a = new FakeVideo();
    const b = new FakeVideo();
    sync.add(a);
    sync.add(b);
    a.becomeReady();
    b.becomeReady();

    a.currentTime = 2.0;
    b.currentTime = 1.5; // 0.5s behind — beyond tolerance
    sync.correctDrift();
    expect(b.currentTime).toBe(2.0);
    expect(a.currentTime).toBe(2.0); // the leader is never moved
  });

  it("leaves sub-tolerance offsets alone (no jitter within a couple of frames)", () => {
    const sync = makeSync();
    const a = new FakeVideo();
    const b = new FakeVideo();
    sync.add(a);
    sync.add(b);
    a.becomeReady();
    b.becomeReady();

    a.currentTime = 2.0;
    b.currentTime = 1.97; // 0.03s — within tolerance
    sync.correctDrift();
    expect(b.currentTime).toBe(1.97);
  });

  it("does not yank a video across a loop boundary (large spread is left to re-converge)", () => {
    const sync = makeSync();
    const a = new FakeVideo();
    const b = new FakeVideo();
    sync.add(a);
    sync.add(b);
    a.becomeReady();
    b.becomeReady();

    a.currentTime = 3.9; // near the end of the loop
    b.currentTime = 0.05; // just wrapped — huge apparent gap
    sync.correctDrift();
    expect(b.currentTime).toBe(0.05); // untouched
    expect(a.currentTime).toBe(3.9);
  });

  it("never fights a user who paused one side", () => {
    const sync = makeSync();
    const a = new FakeVideo();
    const b = new FakeVideo();
    sync.add(a);
    sync.add(b);
    a.becomeReady();
    b.becomeReady();

    a.currentTime = 2.0;
    b.paused = true; // user paused B
    b.currentTime = 1.0;
    sync.correctDrift();
    expect(b.currentTime).toBe(1.0); // not corrected while paused
  });

  it("stops tracking a removed video and resets when the last one leaves", () => {
    const sync = makeSync();
    const a = new FakeVideo();
    sync.add(a);
    a.becomeReady();
    expect(sync.isStarted).toBe(true);
    sync.remove(a);
    expect(sync.isStarted).toBe(false);
  });
});
