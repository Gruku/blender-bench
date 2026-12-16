// User intent: Reddit-quality motion clips. MP4 (h264, yuv420p, faststart) and GIF are
// encoded by ffmpeg from deterministic frames the page hands over, not by real-time
// browser capture (which judders under load) or in-browser GIF quantizing.
import { spawn, spawnSync } from "node:child_process";

/** Frames arrive as JPEG (default, fast) or PNG; ffmpeg needs to be told which decoder. */
const DECODER = { jpeg: "mjpeg", png: "png" };

function inputArgs(fps, frameFormat) {
  return ["-y", "-hide_banner", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", DECODER[frameFormat] ?? "mjpeg", "-i", "-"];
}

/** ffmpeg args that turn piped frames at `fps` into a web-safe MP4. */
export function mp4Args(out, { fps = 30, frameFormat = "jpeg" } = {}) {
  return [
    ...inputArgs(fps, frameFormat),
    // JPEG frames are full-range ("yuvj420p"); players and Reddit expect limited-range
    // yuv420p, so convert the range explicitly rather than let it be flagged pc.
    "-vf", "scale=out_range=tv:out_color_matrix=bt709",
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-colorspace", "bt709",
    "-crf", "18",
    "-preset", "medium",
    "-movflags", "+faststart",
    out,
  ];
}

/**
 * ffmpeg args that turn the SAME piped frames into a looping GIF at `gifFps`, at
 * the frames' own size (no scale): one palette for the whole clip, then dithered
 * mapping — far better than per-frame quantizing, and no in-browser encoder.
 */
export function gifArgs(out, { fps = 30, gifFps = 12, frameFormat = "jpeg" } = {}) {
  return [
    ...inputArgs(fps, frameFormat),
    "-filter_complex",
    `[0:v]fps=${gifFps},split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=5`,
    "-loop", "0",
    out,
  ];
}

/** Throws a clear error when ffmpeg or libx264 is unavailable. */
export function checkFfmpeg() {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
  if (r.error || r.status !== 0) {
    throw new Error("ffmpeg was not found on PATH. Install it (e.g. `winget install Gyan.FFmpeg`) to render mp4/gif clips.");
  }
  if (!/libx264/.test(r.stdout)) throw new Error("this ffmpeg build has no libx264 encoder; mp4 clips need it.");
}

/**
 * Feed one frame stream to several ffmpeg encoders at once (mp4 and gif from the
 * same frames). `outputs` is [{ format: "mp4"|"gif", path }].
 */
export class FrameEncoders {
  constructor(outputs, opts = {}) {
    this.procs = outputs.map(({ format, path }) => {
      const args = format === "gif" ? gifArgs(path, opts) : mp4Args(path, opts);
      const proc = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      proc.stderr.on("data", (d) => (stderr += d));
      const done = new Promise((resolve, reject) => {
        proc.on("error", reject);
        proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg (${format}) exited ${code}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`))));
      });
      done.catch(() => {}); // surfaced by finish(); avoid an unhandled rejection meanwhile
      proc.stdin.on("error", () => {}); // a dead ffmpeg reports through `done`
      return { proc, done };
    });
  }

  /** Write one encoded frame (Buffer) to every encoder, honouring backpressure. */
  async write(buf) {
    for (const { proc } of this.procs) {
      if (!proc.stdin.write(buf)) await new Promise((r) => proc.stdin.once("drain", r));
    }
  }

  async finish() {
    for (const { proc } of this.procs) proc.stdin.end();
    await Promise.all(this.procs.map((p) => p.done));
  }

  abort() {
    for (const { proc } of this.procs) proc.kill();
  }
}
