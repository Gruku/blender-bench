// User intent: pin the clip timing rules (length, frame phase, video loop) so a
// re-render of the Reddit pack cannot silently change how long or how smooth clips are.
import { describe, it, expect } from "vitest";
import { clipDurationSec, frameCount, framePhase, videoTimeAt, TURNTABLE_SECONDS, MAX_VIDEO_SECONDS, CLIP_FPS } from "./clipTiming";

describe("clipDurationSec", () => {
  it("is one turntable turn when no panel has a video", () => {
    expect(clipDurationSec([null, null, null, null])).toBe(TURNTABLE_SECONDS);
    expect(clipDurationSec([])).toBe(TURNTABLE_SECONDS);
  });
  it("is the longest video, capped", () => {
    expect(clipDurationSec([null, 4, 7.5, null])).toBe(7.5);
    expect(clipDurationSec([4, 90])).toBe(MAX_VIDEO_SECONDS);
  });
  it("ignores unusable durations (NaN / Infinity / 0)", () => {
    expect(clipDurationSec([Infinity, NaN, 0])).toBe(TURNTABLE_SECONDS);
    expect(clipDurationSec([Infinity, 5])).toBe(5);
  });
});

describe("frame timing", () => {
  it("12 s at 30 fps is 360 frames", () => {
    expect(frameCount(TURNTABLE_SECONDS)).toBe(360);
    expect(frameCount(1, CLIP_FPS)).toBe(30);
    expect(frameCount(0)).toBe(1);
  });
  it("phases run 0..<1 so the loop closes without a duplicate frame", () => {
    expect(framePhase(0, 360)).toBe(0);
    expect(framePhase(359, 360)).toBeLessThan(1);
    expect(framePhase(180, 360)).toBe(0.5);
  });
});

describe("videoTimeAt", () => {
  it("maps phase to seconds within the clip", () => {
    expect(videoTimeAt(0.5, 10, 10)).toBeCloseTo(5);
  });
  it("loops a shorter video", () => {
    expect(videoTimeAt(0.75, 12, 4)).toBeCloseTo(1); // 9 s into a 4 s loop
  });
  it("stays strictly under the video's end", () => {
    expect(videoTimeAt(0.999999, 4, 4)).toBeLessThan(4);
    expect(videoTimeAt(0, 4, 4)).toBe(0);
  });
});
