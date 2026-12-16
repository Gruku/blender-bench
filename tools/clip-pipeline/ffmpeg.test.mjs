// User intent: the ffmpeg command lines ARE the Reddit video quality contract; pin them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mp4Args, gifArgs } from "./ffmpeg.mjs";

test("mp4 args: piped jpeg frames at 30 fps -> h264 yuv420p crf18 faststart", () => {
  const a = mp4Args("out.mp4");
  assert.deepEqual(a.slice(a.indexOf("-f")), [
    "-f", "image2pipe", "-framerate", "30", "-c:v", "mjpeg", "-i", "-",
    "-vf", "scale=out_range=tv:out_color_matrix=bt709",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-crf", "18", "-preset", "medium", "-movflags", "+faststart", "out.mp4",
  ]);
});

test("png input swaps the decoder only", () => {
  assert.ok(mp4Args("o.mp4", { frameFormat: "png" }).includes("png"));
});

test("gif args: 12 fps palettegen/paletteuse, no scaling, looping, same input", () => {
  const a = gifArgs("out.gif");
  const fc = a[a.indexOf("-filter_complex") + 1];
  assert.match(fc, /fps=12/);
  assert.match(fc, /palettegen/);
  assert.match(fc, /paletteuse/);
  assert.ok(!/(^|[^\w])scale=/.test(fc));
  assert.equal(a[a.indexOf("-loop") + 1], "0");
  assert.equal(a.at(-1), "out.gif");
  const m = mp4Args("x");
  assert.deepEqual(a.slice(0, a.indexOf("-i") + 2), m.slice(0, m.indexOf("-i") + 2));
});
