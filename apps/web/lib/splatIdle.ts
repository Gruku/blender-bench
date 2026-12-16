// User intent: a splat nobody is touching slowly turns, so the 3D-ness reads at a glance, and any input hands the
// camera straight back. The constants live here, once; splatEngine.ts runs the loop.

/** Seconds without input before the splat starts to turn. */
export const IDLE_ROTATE_AFTER_MS = 6000;
/** Orbit speed about the scene pivot (a full turn in a minute). */
export const IDLE_ROTATE_DEG_PER_S = 6;

export type IdleContext = {
  /** The user's toggle (on by default). */
  enabled: boolean;
  /** The reveal has finished: never turn a scene that is still materialising or on its poster. */
  revealed: boolean;
  fly: boolean;
  tabHidden: boolean;
  reducedMotion: boolean;
};

/** Pure decision: should the camera be turning at `now`, given the time of the last user input? */
export function shouldAutoRotate(ctx: IdleContext, lastInputAt: number, now: number): boolean {
  if (!ctx.enabled || !ctx.revealed || ctx.fly || ctx.tabHidden || ctx.reducedMotion) return false;
  return now - lastInputAt >= IDLE_ROTATE_AFTER_MS;
}
