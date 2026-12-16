import "server-only";
import fs from "node:fs";
import path from "node:path";
import { getTask, tasksDir, TASK_ID_RE } from "./tasksData";

// User intent: reference images and starter .blend files for a task live under
// tasks/_assets/<task-id>/ and are recorded in the task's frontmatter (`references`,
// `start_blend`) so the harness can use them. Dev-only; nothing here ever deletes a
// file — "removing" an asset only unlinks it from the frontmatter.

export const ASSETS_SUBDIR = "_assets";
export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp"] as const;
export const BLEND_EXT = ".blend";
// Providers reject images over 5 MB of base64 (~3.75 MB raw) or 8000 px a side; the
// harness refuses such runs, so refuse the upload here instead.
export const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;
export const MAX_IMAGE_DIM = 8000;
export const MAX_BLEND_BYTES = 50 * 1024 * 1024;

export type AssetKind = "image" | "blend";

export class AssetError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function assetKind(name: string): AssetKind | null {
  const ext = path.extname(name).toLowerCase();
  if ((IMAGE_EXTS as readonly string[]).includes(ext)) return "image";
  return ext === BLEND_EXT ? "blend" : null;
}

/** Reduce an uploaded name to a safe basename; throws on anything unusable. */
export function sanitizeAssetName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "");
  const ext = path.extname(cleaned);
  const stem = cleaned.slice(0, cleaned.length - ext.length).replace(/\.+/g, "-").slice(0, 60);
  if (!stem || !assetKind(`x${ext}`)) throw new AssetError("only .png, .jpg, .jpeg, .webp and .blend files are accepted");
  return `${stem}${ext.toLowerCase()}`;
}

/** Magic-byte check so a renamed file can't masquerade as an image or .blend. */
export function matchesKind(kind: AssetKind, ext: string, head: Uint8Array): boolean {
  const at = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  if (kind === "blend") {
    const text = Buffer.from(head.slice(0, 7)).toString("latin1");
    // Plain "BLENDER", gzip, or zstd (Blender 3+/5.x compressed saves).
    return text === "BLENDER" || at(0x1f, 0x8b) || at(0x28, 0xb5, 0x2f, 0xfd);
  }
  if (ext === ".png") return at(0x89, 0x50, 0x4e, 0x47);
  if (ext === ".jpg" || ext === ".jpeg") return at(0xff, 0xd8, 0xff);
  return Buffer.from(head.slice(0, 4)).toString("latin1") === "RIFF"
    && Buffer.from(head.slice(8, 12)).toString("latin1") === "WEBP";
}

/** Pixel size from the PNG/JPEG/WebP header, or null when it can't be read. */
export function imageDimensions(d: Uint8Array): { w: number; h: number } | null {
  const b = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  try {
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1];
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        if (m === 0xff) { i++; continue; }
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(m)) {
          return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
        }
        i += 2 + b.readUInt16BE(i + 2);
      }
      return null;
    }
    if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
      const kind = b.toString("latin1", 12, 16);
      if (kind === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
      if (kind === "VP8L") {
        const bits = b.readUInt32LE(21);
        return { w: 1 + (bits & 0x3fff), h: 1 + ((bits >> 14) & 0x3fff) };
      }
      if (kind === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    }
  } catch {
    return null;
  }
  return null;
}

export function assetDir(id: string, root: string = tasksDir()): string {
  return path.join(root, ASSETS_SUBDIR, id);
}

/** The frontmatter path of an asset, relative to the tasks dir. */
export function assetRel(id: string, name: string): string {
  return `${ASSETS_SUBDIR}/${id}/${name}`;
}

/** Resolve an asset file for serving; null unless it is a plain file inside the task's asset dir. */
export function resolveAssetFile(id: string, name: string, root: string = tasksDir()): string | null {
  if (!TASK_ID_RE.test(id) || name !== path.basename(name) || !assetKind(name)) return null;
  const full = path.join(assetDir(id, root), name);
  if (path.dirname(full) !== assetDir(id, root)) return null;
  try {
    return fs.statSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

export type AssetEntry = { name: string; path: string; kind: AssetKind; bytes: number; linked: boolean; start: boolean };

/** Files on disk for a task, flagged by whether the frontmatter references them. */
export function listAssets(id: string, root: string = tasksDir()): AssetEntry[] {
  const task = getTask(id, root);
  if (!task || !TASK_ID_RE.test(id)) return [];
  const linked = new Set(task.references ?? []);
  let names: string[];
  try {
    names = fs.readdirSync(assetDir(id, root));
  } catch {
    return [];
  }
  const out: AssetEntry[] = [];
  for (const name of names.sort()) {
    const kind = assetKind(name);
    const full = resolveAssetFile(id, name, root);
    if (!kind || !full) continue;
    const rel = assetRel(id, name);
    out.push({ name, path: rel, kind, bytes: fs.statSync(full).size, linked: linked.has(rel), start: task.startBlend === rel });
  }
  return out;
}

/**
 * Set (string) or remove (null) one `key:` header in a task file, touching nothing else.
 * Inserts at the end of the header block; keeps the file's line endings.
 */
export function setHeaderField(raw: string, key: string, value: string | null): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const sep = lines.findIndex((l) => l.trim() === "---");
  if (sep === -1) throw new AssetError("task file has no frontmatter separator", 500);
  const idx = lines.slice(0, sep).findIndex((l) => l.startsWith(`${key}:`));
  if (value === null) {
    if (idx !== -1) lines.splice(idx, 1);
  } else if (idx !== -1) {
    lines[idx] = `${key}: ${value}`;
  } else {
    lines.splice(sep, 0, `${key}: ${value}`);
  }
  return lines.join(eol);
}

/** Rewrite the references / start_blend headers from the given state. */
export function applyLinks(raw: string, references: string[], startBlend: string | null): string {
  let next = setHeaderField(raw, "references", references.length ? `[${references.join(", ")}]` : null);
  next = setHeaderField(next, "start_blend", startBlend);
  // Supplied inputs are agentic-only: the harness refuses to load a task that links
  // them yet declares another mode. Unlinking everything drops only the `[full]` we set.
  if (references.length || startBlend) next = setHeaderField(next, "modes", "[full]");
  else if (/^modes:\s*\[\s*full\s*\]\s*$/m.test(next.split(/\r?\n---\r?\n/)[0])) next = setHeaderField(next, "modes", null);
  return next;
}

function taskFile(id: string, root: string): string {
  if (!TASK_ID_RE.test(id) || !getTask(id, root)) throw new AssetError(`no such task: ${id}`, 404);
  return path.join(root, `${id}.md`);
}

/** Store an uploaded file (never overwriting) and link it into the task's references. */
export function saveAsset(id: string, rawName: string, data: Buffer, root: string = tasksDir()): AssetEntry {
  const file = taskFile(id, root);
  const name = sanitizeAssetName(rawName);
  const ext = path.extname(name);
  const kind = assetKind(name)!;
  if (data.length === 0) throw new AssetError("empty file");
  if (data.length > (kind === "image" ? MAX_IMAGE_BYTES : MAX_BLEND_BYTES)) {
    const cap = (kind === "image" ? MAX_IMAGE_BYTES : MAX_BLEND_BYTES) / 1024 / 1024;
    throw new AssetError(`file too large (max ${cap} MB for ${kind} files)`, 413);
  }
  if (!matchesKind(kind, ext, data.subarray(0, 16))) throw new AssetError(`file content is not a valid ${ext} file`);
  if (kind === "image") {
    const dims = imageDimensions(data.subarray(0, 1 << 20));
    if (dims && Math.max(dims.w, dims.h) > MAX_IMAGE_DIM) {
      throw new AssetError(`image is ${dims.w}x${dims.h} px (max ${MAX_IMAGE_DIM} px on the long edge)`, 413);
    }
  }

  const dir = assetDir(id, root);
  fs.mkdirSync(dir, { recursive: true });
  let finalName = name;
  for (let n = 2; fs.existsSync(path.join(dir, finalName)); n++) {
    finalName = `${name.slice(0, name.length - ext.length)}-${n}${ext}`;
  }
  fs.writeFileSync(path.join(dir, finalName), data, { flag: "wx" });

  const task = getTask(id, root)!;
  const rel = assetRel(id, finalName);
  const refs = [...(task.references ?? []), rel];
  fs.writeFileSync(file, applyLinks(fs.readFileSync(file, "utf8"), refs, task.startBlend ?? null), "utf8");
  return listAssets(id, root).find((a) => a.name === finalName)!;
}

export type LinkAction = "link" | "unlink" | "start" | "clear-start";

/** Change what the frontmatter records about a file already on disk; files are never deleted. */
export function updateLinks(id: string, name: string, action: LinkAction, root: string = tasksDir()): AssetEntry[] {
  const file = taskFile(id, root);
  if (!resolveAssetFile(id, name, root)) throw new AssetError("no such asset", 404);
  const task = getTask(id, root)!;
  const rel = assetRel(id, name);
  const others = (task.references ?? []).filter((r) => r !== rel);
  // clear-start only changes start_blend; references stay exactly as they were.
  let refs = action === "clear-start" ? [...(task.references ?? [])] : others;
  let start = task.startBlend ?? null;
  if (action === "link") refs = [...refs, rel];
  else if (action === "start") {
    if (assetKind(name) !== "blend") throw new AssetError("only a .blend can be the start_blend");
    start = rel;
  } else if (action === "clear-start" && start === rel) start = null;
  else if (action === "unlink") {
    if (start === rel) start = null;
  }
  // A start_blend is itself a linked input; keep references in step with it.
  if (action === "start" && !refs.includes(rel)) refs = [...refs, rel];
  fs.writeFileSync(file, applyLinks(fs.readFileSync(file, "utf8"), refs, start), "utf8");
  return listAssets(id, root);
}
