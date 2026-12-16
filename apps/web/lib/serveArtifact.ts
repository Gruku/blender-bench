// User intent: one front door for serving a run's render/media file over HTTP so
// the public renders route and the blind-vote asset route share identical
// filename-whitelist, traversal, and byte-range logic. Range support is the
// reason this exists: WebM (orbit + animation) seeking needs 206 partial
// responses, and that logic must live in exactly one place, not be re-derived
// per route.
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { IMAGE_WIDTHS, type ImageWidth } from "./imageUrl";
import { publicRedactionOn, redactForPublic, redactJsonForPublic } from "./redact";

const NAME_RE = /^[\w.-]+$/;
const EXT_RE = /\.(png|jpe?g|webp|webm|mp4)$/i;
const CONTENT_TYPE: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
};

function notFound(): Response {
  // no-store: a CDN in front of these routes must not keep a miss for a file that lands later.
  return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
}

type ParsedRange = { start: number; end: number };

/**
 * Parse a single HTTP byte-range against a known file size. Supports the three
 * standard forms — `bytes=start-end`, `bytes=start-` (open-ended), and
 * `bytes=-suffix` (last N bytes) — and returns "invalid" for anything malformed
 * or unsatisfiable (start past EOF, suffix of zero, multi-range). A range whose
 * end runs past EOF is clamped to the last byte rather than rejected.
 */
export function parseRange(header: string, size: number): ParsedRange | "invalid" {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return "invalid";
  const [, startStr, endStr] = m;
  if (startStr === "" && endStr === "") return "invalid";

  let start: number;
  let end: number;
  if (startStr === "") {
    // Suffix range: the last `suffix` bytes. A zero-length suffix is unsatisfiable.
    const suffix = Number(endStr);
    if (suffix === 0) return "invalid";
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? size - 1 : Number(endStr);
  }

  if (start > end) return "invalid";
  if (start >= size) return "invalid"; // start beyond EOF is unsatisfiable
  if (end >= size) end = size - 1; // clamp an over-long end to the last byte
  return { start, end };
}

/**
 * Serve `<rendersDir>/<file>` with the shared safety gate and HTTP Range support.
 * `file` must be a bare basename with an allowed media extension; the resolved
 * path must stay inside `rendersDir`. Callers resolve `rendersDir` from a run id
 * (public route) or a vote token (blind route) and own that check; this function
 * owns everything from the filename down. Responses always carry
 * `Accept-Ranges: bytes` and private browser caching (including blind tokens).
 */
export function serveArtifact(rendersDir: string, file: string, req: Request): Response {
  if (!NAME_RE.test(file) || !EXT_RE.test(file) || file !== path.basename(file)) {
    return notFound();
  }

  const filePath = path.join(rendersDir, file);
  // Defense-in-depth: the resolved path must stay inside the renders dir.
  if (path.relative(rendersDir, filePath).includes("..")) return notFound();

  return serveFile(filePath, CONTENT_TYPE[path.extname(file).toLowerCase()], req);
}

/** Optional display-size images. Raw requests keep byte-range/original behavior. */
export async function serveRender(rendersDir: string, file: string, req: Request): Promise<Response> {
  const width = new URL(req.url).searchParams.get("width");
  if (!width) return serveArtifact(rendersDir, file, req);
  if (!(IMAGE_WIDTHS as readonly number[]).includes(Number(width)) || !NAME_RE.test(file) || !/\.(png|jpe?g|webp)$/i.test(file) || file !== path.basename(file)) return notFound();
  try {
    const { serveImageVariant } = await import("./imageVariants");
    return await serveImageVariant(path.join(rendersDir, file), Number(width) as ImageWidth, req);
  } catch {
    // Legacy/broken images or unavailable codec: preserve the original response.
    return serveArtifact(rendersDir, file, req);
  }
}

/** Caller owns path validation. Stream with backpressure; never buffer a GLB/video
 * per visitor. Browser caches are private so blind tokens cannot enter a CDN. */
export function serveFile(
  filePath: string,
  type: string,
  req: Request,
  opts?: {
    cacheControl?: string;
    /** Blind route: no validators (ETag/Last-Modified fingerprint a run by size+mtime), no caching. */
    blind?: boolean;
    /** Extra response headers (CORS for CDN-served files); a Cache-Control here wins over the policies above. */
    headers?: Record<string, string>;
  },
): Response {

  // A miss keeps the caller's extra headers (CORS on CDN-served routes) but is never cacheable.
  const miss = () =>
    opts?.headers ? new Response("Not found", { status: 404, headers: { ...opts.headers, "Cache-Control": "no-store" } }) : notFound();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return miss();
  } catch {
    return miss();
  }

  const size = stat.size;
  const etag = `W/"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
  const modified = stat.mtime.toUTCString();
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Cache-Control": opts?.blind ? "private, max-age=600" : (opts?.cacheControl ?? "private, max-age=60, must-revalidate"),
    "Accept-Ranges": "bytes",
    ...opts?.headers,
  };
  if (!opts?.blind) {
    headers["ETag"] = etag;
    headers["Last-Modified"] = modified;
  }

  const match = opts?.blind ? null : req.headers.get("if-none-match");
  if (!opts?.blind && match?.split(",").some((tag) => tag.trim() === etag || tag.trim() === "*") ||
      (!opts?.blind && !match && req.headers.get("if-modified-since") === modified)) {
    return new Response(null, { status: 304, headers });
  }

  const body = (start = 0, end = size - 1): BodyInit | null => {
    if (req.method === "HEAD" || size === 0) return null;
    return Readable.toWeb(fs.createReadStream(filePath, { start, end })) as ReadableStream<Uint8Array>;
  };

  const ifRange = req.headers.get("if-range");
  const rangeHeader = !ifRange || (!opts?.blind && ifRange === modified) ? req.headers.get("range") : null;
  if (rangeHeader) {
    const parsed = parseRange(rangeHeader, size);
    if (parsed === "invalid") {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${size}` },
      });
    }
    const { start, end } = parsed;
    return new Response(body(start, end), {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }

  return new Response(body(), {
    status: 200,
    headers: { ...headers, "Content-Length": String(size) },
  });
}

/**
 * A small JSON sidecar (camera, lighting) through the public redaction (lib/redact), so a path or host a
 * model or the runner wrote into it never reaches a visitor. Reads the whole file: never use it for media.
 * Under BENCH_DEV the bytes go out unchanged.
 */
export function serveRedactedJson(filePath: string, cacheControl: string): Response {
  let raw: string;
  try {
    if (!fs.statSync(filePath).isFile()) return notFound();
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return notFound();
  }
  let body = raw;
  if (publicRedactionOn()) {
    try {
      body = JSON.stringify(redactJsonForPublic(JSON.parse(raw)));
    } catch {
      body = redactForPublic(raw);
    }
  }
  return new Response(body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": cacheControl } });
}
