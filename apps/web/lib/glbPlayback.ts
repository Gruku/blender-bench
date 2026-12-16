// User intent: let people play, pause and scrub the animation clips an exported GLB carries, inside the
// existing 3D viewer. One GlbPlayback per displayed scene: it owns the AnimationMixer, the chosen clip(s)
// and the timeline clock, and is rebuilt (state carried over) when the proxy scene is swapped for the full one.
import * as THREE from "three";
import {
  advanceTime,
  clampTime,
  clipLocalTime,
  clipTargets,
  findByKey,
  planClips,
  resolveOption,
  type ClipOption,
  type ClipPlan,
} from "./glbAnimation";

/** What survives a scene swap, a scrub from a synced sibling, or a remount. */
/**
 * `chosen` is the person's own clip pick (ClipOption.key), or null while they never picked: an unchosen
 * selection is the scene's default and must NOT be carried to another scene, whose default can differ.
 */
export type PlaybackState = { chosen: string | null; time: number; playing: boolean; loop: boolean };

/** Listeners hear about time only this often while playing (seconds), so a UI bound to it stays cheap. */
const NOTIFY_STEP = 1 / 30;

export class GlbPlayback {
  readonly plan: ClipPlan | null;
  private readonly mixer: THREE.AnimationMixer;
  private readonly root: THREE.Object3D;
  private readonly clips: THREE.AnimationClip[];
  private readonly actions = new Map<number, THREE.AnimationAction>();
  private readonly culled: THREE.Object3D[] = [];
  private readonly listeners = new Set<() => void>();
  private option: ClipOption | null;
  private chosenKey: string | null = null;
  private _time = 0;
  private _playing = false;
  private _loop = true;
  private lastNotified = 0;
  private version = 0;
  private disposed = false;

  constructor(root: THREE.Object3D, clips: THREE.AnimationClip[], init?: Partial<PlaybackState>) {
    this.root = root;
    this.clips = clips;
    this.mixer = new THREE.AnimationMixer(root);
    this.plan = planClips(
      clips.map((c) => ({ name: c.name, duration: c.duration, targets: clipTargets(c.tracks.map((t) => t.name)) })),
    );
    const wanted = this.plan ? findByKey(this.plan, init?.chosen) : null;
    this.option = wanted ?? (this.plan ? resolveOption(this.plan, null) : null);
    this.chosenKey = wanted?.key ?? null;
    this._loop = init?.loop ?? true;
    if (this.plan) {
      // A skinned mesh's culling sphere is measured once, at the pose it had then; an animated skeleton
      // leaves it, so the mesh would blink out at the screen edge. Not worth culling a few skinned meshes.
      root.traverse((o) => {
        if ((o as THREE.SkinnedMesh).isSkinnedMesh && o.frustumCulled) {
          o.frustumCulled = false;
          this.culled.push(o);
        }
      });
      this._time = clampTime(init?.time ?? 0, this.duration);
      this.apply();
      this._playing = Boolean(init?.playing) && this.duration > 0;
    }
  }

  get hasClips(): boolean {
    return this.plan !== null;
  }
  get selected(): ClipOption | null {
    return this.option;
  }
  get duration(): number {
    return this.option?.duration ?? 0;
  }
  get time(): number {
    return this._time;
  }
  get playing(): boolean {
    return this._playing;
  }
  get loop(): boolean {
    return this._loop;
  }
  get state(): PlaybackState {
    return { chosen: this.chosenKey, time: this._time, playing: this._playing, loop: this._loop };
  }

  /** Bumps on every change a UI should redraw for; pair with subscribe() in useSyncExternalStore. */
  getVersion = (): number => this.version;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  play(): void {
    if (!this.option || this.duration <= 0) return;
    if (!this._loop && this._time >= this.duration) this._time = 0; // PLAY on a finished clip replays it
    this._playing = true;
    this.apply();
    this.notify();
  }
  pause(): void {
    if (!this._playing) return;
    this._playing = false;
    this.notify();
  }
  toggle(): void {
    if (this._playing) this.pause();
    else this.play();
  }
  setLoop(loop: boolean): void {
    if (this._loop === loop) return;
    this._loop = loop;
    this.notify();
  }
  seek(time: number): void {
    if (!this.option) return;
    this._time = clampTime(time, this.duration);
    this.apply();
    this.notify();
  }
  /** Pick another clip (or ALL). It starts from its first frame; playing/paused is kept. */
  select(id: string): void {
    if (!this.plan || !this.option) return;
    const next = resolveOption(this.plan, id);
    this.chosenKey = next.key; // an explicit pick, even of the default, is the person's choice
    if (next.id === this.option.id) return;
    this.setOption(next);
    this._time = 0;
    this.apply();
    this.notify();
  }
  /**
   * Continue from another scene's playback (proxy -> full swap). The clip carries over only if the person
   * picked one, matched by key in this scene; otherwise this scene's own default stands. Time and play
   * state carry either way.
   */
  restore(state: PlaybackState): void {
    if (!this.plan || !this.option) return;
    const wanted = findByKey(this.plan, state.chosen);
    this.chosenKey = wanted?.key ?? null;
    const next = wanted ?? resolveOption(this.plan, null);
    if (next.id !== this.option.id) this.setOption(next);
    this.applyRemote(state);
  }
  private setOption(next: ClipOption): void {
    for (const [index, action] of this.actions) {
      if (!next.clips.includes(index)) action.stop(); // stop() puts the nodes it drove back to their rest pose
    }
    this.option = next;
  }
  /** Adopt a sibling pane's play/pause/loop/time (clamped to this scene's own length). */
  applyRemote(state: { playing: boolean; loop: boolean; time: number }): void {
    if (!this.option) return;
    this._loop = state.loop;
    const d = this.duration;
    this._time = clampTime(state.loop && d > 0 && state.time > d ? state.time % d : state.time, d);
    this._playing = state.playing && d > 0;
    this.apply();
    this.notify();
  }

  /** Advance the clock; the render loop calls this every frame and it is free while paused. */
  tick(dt: number): boolean {
    if (!this._playing || !this.option) return false;
    const before = this._time;
    const next = advanceTime(before, dt, this.duration, this._loop);
    this._time = next.time;
    if (next.ended) this._playing = false;
    this.apply();
    if (next.ended || next.time < before || Math.abs(next.time - this.lastNotified) >= NOTIFY_STEP) this.notify();
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this._playing = false;
    this.mixer.stopAllAction();
    for (const clip of this.clips) this.mixer.uncacheClip(clip);
    this.mixer.uncacheRoot(this.root);
    this.actions.clear();
    for (const o of this.culled) o.frustumCulled = true;
    this.culled.length = 0;
    this.listeners.clear();
  }

  private notify(): void {
    this.lastNotified = this._time;
    this.version++;
    for (const fn of this.listeners) fn();
  }

  /** Pose every selected clip at the timeline time; a clip shorter than the timeline holds its last frame. */
  private apply(): void {
    if (!this.option || this.disposed) return;
    for (const index of this.option.clips) {
      let action = this.actions.get(index);
      if (!action) {
        action = this.mixer.clipAction(this.clips[index]);
        this.actions.set(index, action);
      }
      if (!action.isRunning()) action.play();
      action.time = clipLocalTime(this._time, this.clips[index].duration);
    }
    this.mixer.update(0);
  }
}
