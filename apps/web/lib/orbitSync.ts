// User intent: keep the two blind-vote orbit videos frame-aligned so a voter
// never compares mismatched frames. Dependency-free and framework-agnostic (a
// React wrapper lives in components/OrbitSync.tsx); native `<video controls>`
// keep working, and we never fight a user who pauses or seeks one side.

/**
 * The slice of `HTMLVideoElement` the controller drives. Narrowed to an interface
 * so the readiness/drift state machine is unit-testable with plain fakes — jsdom
 * cannot actually decode or play media.
 */
export interface SyncableVideo {
  currentTime: number;
  readonly paused: boolean;
  readonly seeking: boolean;
  readonly readyState: number;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** HAVE_FUTURE_DATA — enough buffered to begin playback smoothly. */
const READY_STATE = 3;
/** Max tolerated gap before a laggard is snapped forward (~2 frames at 24fps). */
const DRIFT_TOLERANCE_S = 0.08;
/** Above this spread the videos straddle a loop boundary — skip correction so we
 *  never yank one across the wrap; they re-converge on the same side naturally. */
const LOOP_STRADDLE_S = 1.0;
const DRIFT_INTERVAL_MS = 250;

type Entry = {
  video: SyncableVideo;
  ready: boolean;
  onReady: () => void;
  onPlay: () => void;
};

/**
 * Holds a set of orbit videos in lockstep. Two guarantees:
 *  1. Start together — no video plays until EVERY registered video is ready, then
 *     all start from frame 0 on the same tick (autoplay is held back until then).
 *  2. Stay together — a periodic drift check snaps laggards to the furthest-ahead
 *     playing video. Paused or seeking videos are skipped (the user owns those),
 *     so pausing one side never disturbs the other and a resumed video simply
 *     re-aligns on the next natural tick.
 */
export class OrbitSync {
  private entries = new Map<SyncableVideo, Entry>();
  private started = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  // The scheduler is injectable so tests can drive drift correction directly
  // rather than waiting on wall-clock timers.
  constructor(
    private readonly schedule: (fn: () => void, ms: number) => ReturnType<typeof setInterval> = (fn, ms) => globalThis.setInterval(fn, ms),
    private readonly cancel: (handle: ReturnType<typeof setInterval>) => void = handle => globalThis.clearInterval(handle),
    /** false = never start videos on our own (embed without autoplay): they stay paused until the user plays them, drift correction still applies. */
    private readonly autoStart = true,
  ) {
    if (!autoStart) this.started = true;
  }

  add(video: SyncableVideo): void {
    if (this.entries.has(video)) return;
    const entry: Entry = {
      video,
      ready: video.readyState >= READY_STATE,
      onReady: () => this.markReady(video),
      // Autoplay may fire before every side is ready — hold this one at the line.
      onPlay: () => {
        if (!this.started) video.pause();
      },
    };
    this.entries.set(video, entry);
    if (!this.autoStart) {
      this.startTimer();
      return;
    }
    video.addEventListener("loadeddata", entry.onReady);
    video.addEventListener("canplaythrough", entry.onReady);
    video.addEventListener("play", entry.onPlay);
    if (!this.started) {
      video.pause();
      video.currentTime = 0;
    }
    this.maybeStart();
  }

  remove(video: SyncableVideo): void {
    const entry = this.entries.get(video);
    if (!entry) return;
    entry.video.removeEventListener("loadeddata", entry.onReady);
    entry.video.removeEventListener("canplaythrough", entry.onReady);
    entry.video.removeEventListener("play", entry.onPlay);
    this.entries.delete(video);
    if (this.entries.size === 0) {
      this.stopTimer();
      this.started = false;
    }
  }

  dispose(): void {
    for (const video of [...this.entries.keys()]) this.remove(video);
  }

  private markReady(video: SyncableVideo): void {
    const entry = this.entries.get(video);
    if (!entry || entry.ready) return;
    entry.ready = true;
    this.maybeStart();
  }

  private maybeStart(): void {
    if (this.started || this.entries.size === 0) return;
    for (const entry of this.entries.values()) if (!entry.ready) return;
    this.startAll();
  }

  private startAll(): void {
    this.started = true;
    for (const entry of this.entries.values()) {
      entry.video.currentTime = 0;
      void entry.video.play();
    }
    this.startTimer();
  }

  private startTimer(): void {
    if (this.timer !== null) return;
    this.timer = this.schedule(() => this.correctDrift(), DRIFT_INTERVAL_MS);
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
  }

  /**
   * Snap laggards to the furthest-ahead playing video. Paused/seeking videos are
   * skipped so the user's own controls win. Exposed for unit tests (the injected
   * scheduler calls it on an interval in the browser).
   */
  correctDrift(): void {
    const active = [...this.entries.values()].filter(
      (entry) => entry.ready && !entry.video.paused && !entry.video.seeking,
    );
    if (active.length < 2) return;
    const times = active.map((entry) => entry.video.currentTime);
    if (Math.max(...times) - Math.min(...times) > LOOP_STRADDLE_S) return;
    const leader = active.reduce((a, b) => (b.video.currentTime > a.video.currentTime ? b : a));
    for (const entry of active) {
      if (entry === leader) continue;
      if (leader.video.currentTime - entry.video.currentTime > DRIFT_TOLERANCE_S) {
        entry.video.currentTime = leader.video.currentTime;
      }
    }
  }

  /** Test/introspection helper: have all registered videos been started together? */
  get isStarted(): boolean {
    return this.started;
  }
}
