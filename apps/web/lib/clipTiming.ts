// User intent: clip video must be deterministic (frame i at t = i/N), not real-time
// capture that judders under load; animation runs play their own video, so the
// clip length and per-panel seek time come from one pure, tested place.

export const CLIP_FPS = 30;
/** One full turntable turn, so a pure-turntable clip loops seamlessly. */
export const TURNTABLE_SECONDS = 12;
/** Longest an animation clip runs, however long the source videos are. */
export const MAX_VIDEO_SECONDS = 20;

/**
 * Clip length in seconds: the longest panel video capped at MAX_VIDEO_SECONDS, or
 * one turntable turn when no panel has a (usable) video.
 */
export function clipDurationSec(videoDurations: (number | null | undefined)[]): number {
  const usable = videoDurations.filter((d): d is number => typeof d === "number" && Number.isFinite(d) && d > 0);
  if (!usable.length) return TURNTABLE_SECONDS;
  return Math.min(Math.max(...usable), MAX_VIDEO_SECONDS);
}

export function frameCount(durationSec: number, fps: number = CLIP_FPS): number {
  return Math.max(1, Math.round(durationSec * fps));
}

/** Phase in [0,1) of frame `i` of `n`: the last frame stops a step short of the first, so it loops. */
export function framePhase(i: number, n: number): number {
  return i / n;
}

/**
 * Where to seek a panel's own video at clip phase `phase`. Shorter videos loop;
 * the result stays a hair under the duration because seeking to the exact end
 * can land on no frame at all.
 */
export function videoTimeAt(phase: number, clipSec: number, videoSec: number): number {
  const t = phase * clipSec;
  const looped = t % videoSec;
  return Math.min(Math.max(looped, 0), Math.max(videoSec - 0.001, 0));
}
