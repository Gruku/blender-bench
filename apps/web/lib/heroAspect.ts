// User intent: the vote booth is sized to the shape of the renders it shows, so square renders don't sit in wide empty panes.
import "server-only";
import fs from "node:fs";
import path from "node:path";
import { resolveRunDir } from "./runsData";

/** Width / height from a PNG's IHDR (the first 24 bytes); null for anything else. */
export function pngAspect(file: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(24);
    if (fs.readSync(fd, head, 0, 24, 0) < 24 || head.toString("latin1", 12, 16) !== "IHDR") return null;
    const w = head.readUInt32BE(16);
    const h = head.readUInt32BE(20);
    return w > 0 && h > 0 ? w / h : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Width / height from a webm's first video track (Video > PixelWidth, PixelHeight, as ffmpeg writes them); else null. */
export function webmAspect(file: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    const end = fs.readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i + 8 < end; i++) {
      if (buf[i] !== 0xe0 || !(buf[i + 1] & 0x80) || buf[i + 2] !== 0xb0) continue;
      const wLen = buf[i + 3] & 0x7f;
      const h = i + 4 + wLen;
      if (wLen < 1 || wLen > 4 || buf[h] !== 0xba) continue;
      const hLen = buf[h + 1] & 0x7f;
      if (hLen < 1 || hLen > 4 || h + 2 + hLen > end) continue;
      const height = buf.readUIntBE(h + 2, hLen);
      return height > 0 ? buf.readUIntBE(i + 4, wLen) / height || null : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * The widest picture among the runs (the booth gives both sides the same pane): the animation video when a run has one,
 * since that is what the booth opens on and it need not share the still's shape; else the hero. undefined when unreadable.
 */
export function pairAspect(runs: { id: string; renderFiles: string[]; video?: string | null }[]): number | undefined {
  const found = runs.flatMap((run) => {
    const file = run.video ?? run.renderFiles[0];
    const dir = file ? resolveRunDir(run.id) : null;
    if (!dir || !file) return [];
    const aspect = (run.video ? webmAspect : pngAspect)(path.join(dir, "renders", file));
    return aspect ? [aspect] : [];
  });
  return found.length ? Math.max(...found) : undefined;
}
