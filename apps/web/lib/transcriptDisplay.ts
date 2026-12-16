// User intent: one shared, pure toolbox for showing model transcripts readably — decode JSON-escaped
// tool arguments/results into real code and text blocks, flag errors, and split the privacy sanitizer's
// placeholders into pieces so both the CRT run log and the full call inspector render them the same way.

import { PLACEHOLDERS } from "./redact";

/** The privacy sanitizer's placeholders (lib/redact owns the set). */
const PLACEHOLDER_RE = new RegExp(PLACEHOLDERS.join("|"), "g");

export type TextPiece = { kind: "text" | "placeholder"; text: string };

/** Split text into plain pieces and sanitizer placeholders (`<runner>` etc.). Lossless: joining the pieces gives the input. */
export function splitPlaceholders(text: string): TextPiece[] {
  const pieces: TextPiece[] = [];
  let last = 0;
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const at = match.index ?? 0;
    if (at > last) pieces.push({ kind: "text", text: text.slice(last, at) });
    pieces.push({ kind: "placeholder", text: match[0] });
    last = at + match[0].length;
  }
  if (last < text.length) pieces.push({ kind: "text", text: text.slice(last) });
  return pieces;
}

/** One readable chunk of a transcript event: real code, plain text, or pretty JSON. */
export type DisplayBlock = {
  label?: string;
  kind: "code" | "text" | "json";
  text: string;
  /** Characters dropped by capBlock, when the block was cut to bound the page. */
  cut?: number;
  /** Styled as an error (tool failure, traceback). */
  error?: boolean;
};

export type DecodedResult = { status?: string; isError: boolean; blocks: DisplayBlock[] };

/** Per-block size cap for server-rendered / server-parsed text. */
export const BLOCK_CAP = 20_000;

export function capBlock(text: string, cap: number = BLOCK_CAP): { text: string; cut: number } {
  if (text.length <= cap) return { text, cut: 0 };
  let end = cap;
  // Do not split a surrogate pair.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), cut: text.length - end };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

/** "142 lines · 6.1 KB" */
export function sizeNote(text: string): string {
  const lines = lineCount(text);
  const bytes = typeof TextEncoder !== "undefined" ? new TextEncoder().encode(text).length : text.length;
  return `${lines} line${lines === 1 ? "" : "s"} · ${formatBytes(bytes)}`;
}

/** "truncated, 12.4 KB more" */
export function cutNote(cut: number): string {
  return `truncated, ${formatBytes(cut)} more`;
}

export const COLLAPSE_LINES = 14;
export const COLLAPSE_CHARS = 1200;

/** Long blocks start collapsed; short ones show inline. */
export function isLongBlock(text: string): boolean {
  return text.length > COLLAPSE_CHARS || lineCount(text) > COLLAPSE_LINES;
}

/** First non-empty line, clipped, for the collapsed summary. */
export function previewLine(text: string, max = 110): string {
  const first = text.split("\n").find((line) => line.trim() !== "") ?? "";
  const clean = first.trim();
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

const TRACEBACK_RE = /Traceback \(most recent call last\)/;
const ERROR_STATUS_RE = /"status"\s*:\s*"error"/;

/** Cheap, parse-free check used for counts and filters: an error status or a Python traceback. */
export function looksLikeError(text: string): boolean {
  return TRACEBACK_RE.test(text) || ERROR_STATUS_RE.test(text);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parse text that is a JSON object/array/string literal; undefined when it is not. */
function parseJsonLike(text: string): unknown {
  const trimmed = text.trim();
  const first = trimmed[0];
  if (first !== "{" && first !== "[" && first !== '"') return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? "";
}

function pushText(blocks: DisplayBlock[], label: string | undefined, text: string, error: boolean) {
  if (text === "") return;
  blocks.push({ label, kind: "text", text, error: error || undefined });
}

/**
 * Decode a tool result once. Results are usually a JSON string
 * ({"status": "ok"|"error", "result"|"message": ...}); the nested strings are
 * unescaped so line breaks show as lines. A result that is not JSON is shown as is.
 */
export function decodeToolResult(raw: string): DecodedResult {
  let parsed = parseJsonLike(raw);
  // A JSON string literal that itself holds JSON (double-encoded): decode that once more.
  if (typeof parsed === "string") parsed = parseJsonLike(parsed) ?? parsed;
  const tracebackInRaw = TRACEBACK_RE.test(raw);
  if (isPlainObject(parsed)) {
    const status = typeof parsed.status === "string" ? parsed.status : undefined;
    const isError = status === "error" || (status === undefined && parsed.error !== undefined && parsed.error !== null) || tracebackInRaw;
    const blocks: DisplayBlock[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (key === "status" || value === null || value === undefined) continue;
      if (typeof value === "string") {
        const inner = parseJsonLike(value);
        if (isPlainObject(inner) || Array.isArray(inner)) {
          blocks.push({ label: key, kind: "json", text: prettyJson(inner), error: isError || undefined });
        } else {
          pushText(blocks, key, typeof inner === "string" ? inner : value, isError);
        }
      } else {
        blocks.push({ label: key, kind: "json", text: prettyJson(value), error: isError || undefined });
      }
    }
    return { status, isError, blocks };
  }
  if (Array.isArray(parsed)) {
    return { isError: tracebackInRaw, blocks: [{ kind: "json", text: prettyJson(parsed), error: tracebackInRaw || undefined }] };
  }
  const text = typeof parsed === "string" ? parsed : raw;
  const blocks: DisplayBlock[] = [];
  pushText(blocks, undefined, text, tracebackInRaw);
  return { isError: tracebackInRaw, blocks };
}

const MULTILINE_ARG_MIN = 2;

/**
 * Turn tool-call arguments into blocks: a `code` string becomes a real code block,
 * other multi-line strings become text blocks, whatever is left is pretty JSON.
 * Accepts the parsed object or a raw (possibly malformed) JSON string.
 */
export function describeArguments(args: unknown): DisplayBlock[] {
  if (args === undefined || args === null) return [];
  let value = args;
  if (typeof value === "string") {
    const parsed = parseJsonLike(value);
    if (!isPlainObject(parsed)) return value === "" ? [] : [{ label: "arguments", kind: "text", text: value }];
    value = parsed;
  }
  if (!isPlainObject(value)) return [{ label: "arguments", kind: "json", text: prettyJson(value) }];
  const blocks: DisplayBlock[] = [];
  const rest: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === "string" && key === "code") {
      if (v !== "") blocks.push({ label: "code", kind: "code", text: v });
    } else if (typeof v === "string" && lineCount(v) >= MULTILINE_ARG_MIN) {
      blocks.push({ label: key, kind: "text", text: v });
    } else {
      rest[key] = v;
    }
  }
  // Code first, then the other arguments.
  if (Object.keys(rest).length > 0) blocks.push({ label: blocks.length ? "other arguments" : "arguments", kind: "json", text: prettyJson(rest) });
  return blocks;
}

/** Apply capBlock to a block's text, recording how much was cut. */
export function capDisplayBlock(block: DisplayBlock, cap: number = BLOCK_CAP): DisplayBlock {
  const capped = capBlock(block.text, cap);
  return capped.cut > 0 ? { ...block, text: capped.text, cut: capped.cut } : block;
}

/** Keep the first `head` and last `tail` items; the middle is counted, not shipped. */
export function windowItems<T>(items: T[], head: number, tail: number): { head: T[]; tail: T[]; omitted: number } {
  if (items.length <= head + tail) return { head: items, tail: [], omitted: 0 };
  return { head: items.slice(0, head), tail: items.slice(items.length - tail), omitted: items.length - head - tail };
}
