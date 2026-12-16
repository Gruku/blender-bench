"use client";

import { useEffect, useMemo, useState } from "react";
import { screenshotUrl } from "@/lib/artifacts";
import { PlaceholderText, TranscriptBlockView } from "@/components/TranscriptBlocks";
import { decodeToolResult, describeArguments, looksLikeError, type DisplayBlock } from "@/lib/transcriptDisplay";

type EventRecord = Record<string, unknown> & { type?: string; ts?: string };
type Filter = "all" | "calls" | "tools" | "errors";

/** Events rendered per page; search and filters apply before paging. */
const PAGE_SIZE = 100;

/**
 * Shape of the `transcript.withheld` marker the publish security gate leaves in a
 * run dir. The route normalizes it, but this component treats every field as
 * optional anyway — a withheld transcript must still announce itself even if the
 * marker is half-written.
 */
type Withheld = { reason?: unknown; pattern?: unknown; line?: unknown; excerpt?: unknown };

const TOOL_TYPES = new Set(["tool_call", "tool_result", "tool_error", "tool_call_malformed"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value, null, 2);
}

function shortTime(value: unknown): string {
  if (typeof value !== "string") return "";
  const match = value.match(/T(\d{2}:\d{2}:\d{2})/);
  return match?.[1] ?? value;
}

function duration(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${value < 1 ? (value * 1000).toFixed(0) + "ms" : value.toFixed(2) + "s"}`
    : "—";
}

function isErrorEvent(event: EventRecord): boolean {
  if (event.type === "tool_error" || event.type === "tool_call_malformed") return true;
  if (event.type === "tool_result" && typeof event.text === "string" && looksLikeError(event.text)) return true;
  if (event.type === "llm_call" && event.error) return true;
  return event.type === "status" && !["ok", "complete"].includes(String(event.status ?? ""));
}

export function parseTranscriptJsonl(raw: string): { events: EventRecord[]; badLines: number } {
  const events: EventRecord[] = [];
  let badLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (asRecord(parsed)) events.push(parsed as EventRecord);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return { events, badLines };
}

// Lower-cased JSON per event, built once per event on first search.
const SEARCH_TEXT = new WeakMap<EventRecord, string>();
function searchText(event: EventRecord): string {
  let text = SEARCH_TEXT.get(event);
  if (text === undefined) {
    text = JSON.stringify(event).toLowerCase();
    SEARCH_TEXT.set(event, text);
  }
  return text;
}

function ImageParts({ content, runId }: { content: unknown; runId: string }) {
  const urls = asArray(content).flatMap((part) => {
    const record = asRecord(part);
    const image = asRecord(record?.image_url);
    if (typeof image?.url !== "string") return [];
    // Old runs inline data URLs; new runs carry bb-image: markers pointing at
    // the deduplicated screenshots/ sidecars (web-launch-044).
    if (image.url.startsWith("data:image/")) return [image.url];
    if (image.url.startsWith("bb-image:")) {
      return [screenshotUrl(runId, image.url.slice("bb-image:".length))];
    }
    return [];
  });
  if (!urls.length) return null;
  return (
    <div className="txi-images">
      {urls.map((url, index) => <img key={index} src={url} alt={`LLM input ${index + 1}`} />)}
    </div>
  );
}

function DataBlock({ label, value, copy }: { label: string; value: unknown; copy: (text: string) => void }) {
  const text = pretty(value);
  return (
    <div className="txi-data">
      <div className="txi-data-hd">
        <span>{label}</span>
        <button type="button" onClick={() => copy(text)} disabled={!text}>COPY</button>
      </div>
      <pre>{text ? <PlaceholderText text={text} /> : "(empty)"}</pre>
    </div>
  );
}

function MessageCard({ message, index, copy, runId }: {
  message: unknown; index: number; copy: (text: string) => void; runId: string;
}) {
  const record = asRecord(message) ?? {};
  const role = String(record.role ?? "message");
  return (
    <article className={`txi-message role-${role}`}>
      <header>
        <span className="txi-role">{role.toUpperCase()}</span>
        <span>MESSAGE {index + 1}</span>
      </header>
      <DataBlock label="CONTENT" value={record.content} copy={copy} />
      <ImageParts content={record.content} runId={runId} />
      {record.tool_calls !== undefined && (
        <DataBlock label="TOOL CALLS" value={record.tool_calls} copy={copy} />
      )}
      {record.tool_call_id !== undefined && (
        <div className="txi-inline">TOOL CALL ID <b>{String(record.tool_call_id)}</b></div>
      )}
    </article>
  );
}

function AttemptCard({ attempt, copy }: { attempt: unknown; copy: (text: string) => void }) {
  const record = asRecord(attempt) ?? {};
  const request = asRecord(record.request) ?? {};
  const response = asRecord(record.response);
  const error = asRecord(record.error);
  return (
    <details className={`txi-attempt${error ? " has-error" : ""}`}>
      <summary>
        ATTEMPT {String(record.attempt ?? "?")}
        <span>{response ? `HTTP ${String(response.status_code ?? "?")}` : error ? "ERROR" : "NO RESPONSE"}</span>
        <span>{duration(record.duration_s)}</span>
      </summary>
      <div className="txi-attempt-grid">
        <DataBlock label={`${String(request.method ?? "POST")} ${String(request.url ?? "")}`} value={{
          headers: request.headers,
          body: request.body,
          body_base64: request.body_base64,
        }} copy={copy} />
        {response && <DataBlock label={`RESPONSE ${String(response.status_code ?? "")}`} value={{
          headers: response.headers,
          body: response.body,
          body_base64: response.body_base64,
        }} copy={copy} />}
        {error && <DataBlock label="PROVIDER ERROR" value={error} copy={copy} />}
      </div>
    </details>
  );
}

function LlmCallCard({ event, copy, runId }: {
  event: EventRecord; copy: (text: string) => void; runId: string;
}) {
  const request = asRecord(event.request) ?? {};
  const response = asRecord(event.response);
  const error = asRecord(event.error);
  const attempts = asArray(event.provider_attempts);
  const messages = asArray(request.messages);
  const tools = asArray(request.tools);
  // A call carries the whole message history, so its body is only built once opened.
  const [opened, setOpened] = useState(event.call_index === 1);
  return (
    <details
      className={`txi-event txi-call${error ? " has-error" : ""}`}
      open={opened}
      onToggle={(toggle) => setOpened((toggle.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        <span className="txi-kind">LLM CALL {String(event.call_index ?? "?")}</span>
        <span>{String(event.provider_type ?? "provider")}</span>
        <span>{messages.length} messages</span>
        <span>{tools.length} tools</span>
        <span>{attempts.length} attempt{attempts.length === 1 ? "" : "s"}</span>
        <span>{duration(event.duration_s)}</span>
        {error && <b>ERROR</b>}
      </summary>
      {opened && <div className="txi-call-body">
        <div className="txi-section-title">REQUEST MESSAGES</div>
        <div className="txi-messages">
          {messages.map((message, index) => (
            <MessageCard key={index} message={message} index={index} copy={copy} runId={runId} />
          ))}
        </div>
        <details className="txi-subdetails">
          <summary>TOOL SCHEMAS ({tools.length})</summary>
          <DataBlock label="TOOLS" value={tools} copy={copy} />
        </details>
        <div className="txi-section-title">NORMALIZED RESPONSE</div>
        <DataBlock label={error ? "CALL ERROR" : "MODEL TURN"} value={error ?? response} copy={copy} />
        <ImageParts content={response?.text} runId={runId} />
        <div className="txi-section-title">PROVIDER ATTEMPTS ({attempts.length})</div>
        {attempts.length
          ? attempts.map((attempt, index) => <AttemptCard key={index} attempt={attempt} copy={copy} />)
          : <div className="txi-empty-inline">No wire-level attempt data for this provider.</div>}
        <details className="txi-subdetails">
          <summary>RAW EVENT JSON</summary>
          <DataBlock label="LLM_CALL" value={event} copy={copy} />
        </details>
      </div>}
    </details>
  );
}

/** Readable blocks for a tool/other event: code with real line breaks, decoded results, errors. */
function eventBlocks(event: EventRecord, error: boolean): { blocks: DisplayBlock[]; status?: string } {
  const blocks: DisplayBlock[] = [];
  let status: string | undefined;
  if (typeof event.text === "string") {
    if (event.type === "tool_result") {
      const decoded = decodeToolResult(event.text);
      status = decoded.status;
      blocks.push(...decoded.blocks);
    } else {
      blocks.push({ label: "text", kind: "text", text: event.text });
    }
  }
  if (event.arguments !== undefined) blocks.push(...describeArguments(event.arguments));
  if (event.raw_arguments !== undefined) {
    blocks.push(...describeArguments(event.raw_arguments).map((block) => ({ ...block, label: `raw ${block.label ?? "arguments"}` })));
  }
  if (event.error !== undefined && event.error !== null) {
    const failure = event.error;
    if (typeof failure === "string") {
      blocks.push({ label: "error", kind: "text", text: failure, error: true });
    } else {
      // {type, message, ...}: unescape the message so a traceback reads as lines.
      blocks.push(...decodeToolResult(JSON.stringify(failure)).blocks.map((block) => ({ ...block, label: `error ${block.label ?? ""}`.trim(), error: true })));
    }
  }
  return { blocks: error ? blocks.map((block) => ({ ...block, error: true })) : blocks, status };
}

function GenericEventCard({ event, index, copy, runId }: {
  event: EventRecord; index: number; copy: (text: string) => void; runId: string;
}) {
  const error = isErrorEvent(event);
  // New runs reference a deduplicated sidecar (image_ref); old runs inline the
  // base64 (image_b64). Prefer the sidecar, fall back to inline so both play.
  const imageRef = typeof event.image_ref === "string" ? event.image_ref : null;
  const imageB64 = typeof event.image_b64 === "string" ? event.image_b64 : null;
  const imageSrc = imageRef
    ? screenshotUrl(runId, imageRef)
    : imageB64 ? `data:image/png;base64,${imageB64}` : null;
  const title = String(event.name ?? event.tool ?? event.status ?? "");
  const { blocks, status } = eventBlocks(event, error);
  return (
    <details className={`txi-event txi-generic${error ? " has-error" : ""}`} open={error}>
      <summary>
        <span className="txi-kind">{String(event.type ?? "event").toUpperCase()}</span>
        <span>{shortTime(event.ts)}</span>
        <span>{title}</span>
        {event.tool_call_id !== undefined && <span>ID {String(event.tool_call_id)}</span>}
        {status && <span>{status}</span>}
        {error && <b>ERROR</b>}
      </summary>
      <div className="txi-call-body">
        {blocks.map((block, blockIndex) => (
          <TranscriptBlockView key={blockIndex} block={block} onCopy={copy} cutHint="open the raw JSONL for the rest" />
        ))}
        {imageSrc && (
          <div className="txi-images">
            <img src={imageSrc} alt={`${title || "tool"} result`} />
          </div>
        )}
        <details className="txi-subdetails">
          <summary>RAW EVENT JSON</summary>
          <DataBlock label={`EVENT ${index + 1}`} value={event} copy={copy} />
        </details>
      </div>
    </details>
  );
}

/** What the scan found, per marker reason; unknown reasons stay generic rather than guessing. */
function withheldFinding(reason: string): string {
  if (reason === "secret-scan") return "flagged a possible credential";
  if (reason === "privacy-scan") return "found personal information it could not remove";
  return "flagged possible sensitive content";
}

/**
 * The honest face of a quarantined transcript. A withheld transcript is NOT the
 * ordinary "this run has none" case, so it must never look like one: the scan
 * found something and that fact is published alongside the run's safe artifacts.
 * Every marker field is rendered defensively — an unreadable marker still says
 * "withheld" rather than degrading into silence.
 */
function WithheldNotice({ marker }: { marker: Withheld }) {
  const reason = typeof marker.reason === "string" && marker.reason ? marker.reason : "secret-scan";
  const finding = withheldFinding(reason);
  const pattern = typeof marker.pattern === "string" && marker.pattern ? marker.pattern : null;
  const line = typeof marker.line === "number" && Number.isFinite(marker.line) ? marker.line : null;
  const excerpt = typeof marker.excerpt === "string" && marker.excerpt ? marker.excerpt : null;
  return (
    <section className="txi-withheld" aria-label="Transcript withheld">
      <div className="txi-withheld-hd">TRANSCRIPT WITHHELD PENDING REVIEW</div>
      <p className="txi-withheld-body">
        The publish security scan {finding} in this run&rsquo;s full
        transcript, so the transcript was held back and never published. The run&rsquo;s other
        artifacts &mdash; renders, scene, and metrics &mdash; published normally.
      </p>
      <dl className="txi-withheld-facts">
        <div>
          <dt>REASON</dt>
          <dd>{reason}</dd>
        </div>
        <div>
          <dt>PATTERN</dt>
          <dd>{pattern ?? "—"}</dd>
        </div>
        <div>
          <dt>LINE</dt>
          <dd>{line === null ? "—" : line}</dd>
        </div>
      </dl>
      {excerpt && (
        <div className="txi-data">
          <div className="txi-data-hd">
            <span>REDACTED EXCERPT</span>
          </div>
          <pre><PlaceholderText text={excerpt} /></pre>
        </div>
      )}
      <p className="txi-withheld-note">
        The excerpt above was redacted before it left the harness. The flagged value itself
        is not on this site.
      </p>
    </section>
  );
}

export default function FullTranscriptInspector({ runId }: { runId: string }) {
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [badLines, setBadLines] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [withheld, setWithheld] = useState<Withheld | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);

  // A new search or filter starts again from the first page.
  useEffect(() => { setLimit(PAGE_SIZE); }, [filter, query, runId]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setWithheld(null);
    fetch(`/api/transcript/${encodeURIComponent(runId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response): Promise<{ raw: string } | { marker: Withheld }> => {
        // 409 is the security gate's quarantine, not a failure: surface the
        // marker instead of throwing it into the generic error state.
        if (response.status === 409) {
          try {
            const parsed = await response.json();
            return { marker: (asRecord(parsed) ?? {}) as Withheld };
          } catch {
            return { marker: {} };
          }
        }
        if (!response.ok) throw new Error(response.status === 404 ? "No full transcript was published for this run." : `Transcript request failed (${response.status}).`);
        return { raw: await response.text() };
      })
      .then((result) => {
        if ("marker" in result) {
          setWithheld(result.marker);
          return;
        }
        const parsed = parseTranscriptJsonl(result.raw);
        setEvents(parsed.events);
        setBadLines(parsed.badLines);
      })
      .catch((reason) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setError(reason instanceof Error ? reason.message : "Could not load transcript.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [runId]);

  const counts = useMemo(() => ({
    all: events.length,
    calls: events.filter((event) => event.type === "llm_call").length,
    tools: events.filter((event) => TOOL_TYPES.has(event.type ?? "")).length,
    errors: events.filter(isErrorEvent).length,
  }), [events]);

  // Search and filters run over every event, before paging.
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const out: { event: EventRecord; at: number }[] = [];
    events.forEach((event, at) => {
      if (filter === "calls" && event.type !== "llm_call") return;
      if (filter === "tools" && !TOOL_TYPES.has(event.type ?? "")) return;
      if (filter === "errors" && !isErrorEvent(event)) return;
      if (needle && !searchText(event).includes(needle)) return;
      out.push({ event, at });
    });
    return out;
  }, [events, filter, query]);
  const page = visible.slice(0, limit);
  const remaining = visible.length - page.length;

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="txi" aria-label="Full transcript inspector">
      <div className="txi-titlebar">
        <div>
          <span className="txi-dot red"></span><span className="txi-dot amber"></span><span className="txi-dot green"></span>
        </div>
        <div className="txi-title">FULL CALL INSPECTOR</div>
        {/* No raw link when the transcript was withheld — there is nothing to open. */}
        {withheld
          ? <span className="txi-titlebar-flag">WITHHELD</span>
          : <a href={`/api/transcript/${encodeURIComponent(runId)}`} target="_blank" rel="noreferrer">OPEN RAW JSONL ↗</a>}
      </div>
      {/* Search and filters would be dead controls over a withheld transcript. */}
      {!withheld && (
        <div className="txi-toolbar">
          <label>
            <span>SEARCH</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="message, tool, code, error…" />
          </label>
          <div className="txi-filters" aria-label="Transcript event filters">
            {(["all", "calls", "tools", "errors"] as Filter[]).map((name) => (
              <button key={name} type="button" className={filter === name ? "on" : ""} onClick={() => setFilter(name)}>
                {name.toUpperCase()} <b>{counts[name]}</b>
              </button>
            ))}
          </div>
          <div className="txi-copy-state" aria-live="polite">{copied ? "COPIED" : `${page.length} OF ${visible.length} SHOWN`}</div>
        </div>
      )}

      {loading && <div className="txi-state">LOADING COMPLETE TRANSCRIPT…</div>}
      {error && <div className="txi-state error">{error}</div>}
      {withheld && <WithheldNotice marker={withheld} />}
      {!loading && !error && !withheld && (
        <>
          <div className="txi-summary">
            <span><b>{counts.calls}</b> LLM calls</span>
            <span><b>{counts.tools}</b> tool events</span>
            <span><b>{counts.errors}</b> errors</span>
            <span><b>{events.length}</b> total events</span>
            {badLines > 0 && <span className="warn"><b>{badLines}</b> malformed lines skipped</span>}
          </div>
          <div className="txi-events">
            {page.map(({ event, at }) => event.type === "llm_call"
              ? <LlmCallCard key={at} event={event} copy={copy} runId={runId} />
              : <GenericEventCard key={at} event={event} index={at} copy={copy} runId={runId} />)}
            {!visible.length && <div className="txi-state">NO EVENTS MATCH THIS VIEW.</div>}
            {visible.length > 0 && (
              <div className="txi-pager">
                <span>Showing <b>{page.length}</b> of <b>{visible.length}</b> matching events ({events.length} total)</span>
                {remaining > 0 && (
                  <>
                    <button type="button" onClick={() => setLimit((current) => current + PAGE_SIZE)}>
                      SHOW NEXT {Math.min(PAGE_SIZE, remaining)}
                    </button>
                    <button type="button" onClick={() => setLimit(visible.length)}>SHOW ALL ({visible.length})</button>
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
