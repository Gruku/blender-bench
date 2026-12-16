import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Readable } from "node:stream";
import { resolveRunDir } from "@/lib/runsData";
import { publicRedactionOn, redactText, RULES_FINGERPRINT, serverRedactTerms } from "@/lib/redact";
import { openRedactedCopy } from "@/lib/redactedFileCache";

export const dynamic = "force-dynamic";

/** Marker file the publish security gate leaves behind when it quarantines a transcript. */
const WITHHELD_MARKER = "transcript.withheld";

const NO_STORE = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

type WithheldBody = {
  reason: string;
  pattern: string | null;
  line: number | null;
  excerpt: string | null;
};

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * Normalize the on-disk marker into a fixed shape. The file is written by the
 * harness gate, but it is still a file on disk: assume nothing about it. Any
 * missing/mistyped field degrades to null rather than reaching the UI as-is.
 * A marker that will not even parse still means "withheld" — fail closed.
 */
function readWithheld(filePath: string): WithheldBody | null {
  let raw: string;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const record = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};

  const line = record.line;
  return {
    reason: str(record.reason) ?? "secret-scan",
    pattern: str(record.pattern),
    line: typeof line === "number" && Number.isFinite(line) ? line : null,
    excerpt: str(record.excerpt),
  };
}

/**
 * The transcript streamed line by line through the public redaction (lib/redact): a big run's file is
 * ~280 MB, so it is never buffered, and a slow reader applies backpressure through pull().
 */
function redactedLines(filePath: string): ReadableStream<Uint8Array> {
  const lines = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  const iterator = lines[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const terms = serverRedactTerms();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(redactText(value, { terms, secrets: true }) + "\n"));
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      lines.close();
    },
  });
}

/**
 * Serve the complete, credential-redacted JSONL transcript for one run. Public serving (not BENCH_DEV)
 * also redacts personal data per line — defence in depth behind the publish gate; operators see raw text.
 *
 * Three distinct outcomes, deliberately not collapsed into one:
 *   200 — transcript.jsonl exists.
 *   409 — a `transcript.withheld` marker exists: the publish security scan
 *         quarantined the transcript. The marker's (already-redacted) JSON is
 *         the body so the UI can say so out loud instead of showing nothing.
 *   404 — neither file: the run simply never had a transcript.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ run: string }> }) {
  const { run } = await params;
  // resolveRunDir validates the id and finds the run in the active pool or the
  // archive, with containment enforced; both the transcript and the withheld
  // marker below are then read from inside this one verified directory.
  const runDir = resolveRunDir(run);
  if (!runDir) return new Response("Not found", { status: 404 });

  const filePath = path.join(runDir, "transcript.jsonl");
  let size: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile()) size = stat.size;
  } catch {
    size = null;
  }

  if (size === null) {
    const withheld = readWithheld(path.join(runDir, WITHHELD_MARKER));
    if (withheld) {
      return new Response(JSON.stringify(withheld), {
        status: 409,
        headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE },
      });
    }
    return new Response("Not found", { status: 404 });
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Content-Disposition": `inline; filename="${run}.transcript.jsonl"`,
    ...NO_STORE,
  };
  if (publicRedactionOn()) {
    // Redacted once per file version and shared (lib/redactedFileCache): an unauthenticated visitor must not
    // be able to make the server redact a 280 MB file on every request.
    const terms = serverRedactTerms();
    const copy = await openRedactedCopy(
      filePath,
      (line) => redactText(line, { terms, secrets: true }),
      RULES_FINGERPRINT + "|" + terms.join(","),
    );
    if (copy) {
      return new Response(copy.body, {
        status: 200,
        headers: { ...headers, "Content-Length": String(copy.size) },
      });
    }
    // Caching off, over the cap, or the copy failed: stream the redaction directly (length unknown).
    return new Response(redactedLines(filePath), { status: 200, headers });
  }
  return new Response(Readable.toWeb(fs.createReadStream(filePath)) as ReadableStream<Uint8Array>, {
    status: 200,
    headers: { ...headers, "Content-Length": String(size) },
  });
}
