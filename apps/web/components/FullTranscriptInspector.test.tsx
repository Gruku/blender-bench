// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import FullTranscriptInspector, { parseTranscriptJsonl } from "./FullTranscriptInspector";

const LONG_RESULT = `complete-result:${"x".repeat(900)}`;
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const EVENTS = [
  { ts: "2026-01-01T00:00:00Z", type: "system_prompt", text: "full system prompt" },
  {
    ts: "2026-01-01T00:00:01Z", type: "llm_call", call_index: 1,
    provider_type: "OpenRouterProvider", duration_s: 1.25,
    request: {
      messages: [
        { role: "system", content: "full system prompt" },
        { role: "user", content: "make a complete cube" },
      ],
      tools: [{ type: "function", function: { name: "execute_blender_code", description: "complete schema" } }],
    },
    response: {
      text: null,
      tool_calls: [{ id: "call-1", name: "execute_blender_code", raw_arguments: '{ "code" : "x" }' }],
      tokens_in: 100, tokens_out: 20,
    },
    provider_attempts: [{
      attempt: 1, duration_s: 1.1,
      request: { method: "POST", url: "https://openrouter.ai/api/v1/chat/completions", headers: { authorization: "[REDACTED]" }, body: "full request body", body_base64: "ZnVsbCByZXF1ZXN0IGJvZHk=" },
      response: { status_code: 200, headers: {}, body: "full response body", body_base64: "ZnVsbCByZXNwb25zZSBib2R5" },
      error: null,
    }],
    error: null,
  },
  { ts: "2026-01-01T00:00:02Z", type: "tool_result", tool_call_id: "call-1", name: "execute_blender_code", text: LONG_RESULT, image_b64: PIXEL },
  { ts: "2026-01-01T00:00:03Z", type: "tool_error", tool_call_id: "call-2", name: "get_scene_info", error: { type: "RuntimeError", message: "kaboom detail" } },
];
const JSONL = EVENTS.map((event) => JSON.stringify(event)).join("\n") + "\nnot-json\n";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("parseTranscriptJsonl", () => {
  it("keeps complete records and counts malformed lines", () => {
    const parsed = parseTranscriptJsonl(JSONL);
    expect(parsed.events).toHaveLength(4);
    expect(parsed.badLines).toBe(1);
    expect(parsed.events[2].text).toBe(LONG_RESULT);
  });
});

describe("FullTranscriptInspector", () => {
  it("loads and exposes complete calls, payloads, attempts, errors, and images", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSONL, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);

    expect(await screen.findByText("LLM CALL 1")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/transcript/task__model__raw__r1__20260101-000000",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(screen.getByText("make a complete cube")).toBeTruthy();
    expect(document.body.textContent).toContain("complete schema");
    expect(document.body.textContent).toContain("full request body");
    expect(document.body.textContent).toContain("full response body");
    expect(screen.getByText(LONG_RESULT)).toBeTruthy();
    expect(document.body.textContent).toContain("kaboom detail");
    expect(screen.getByAltText("execute_blender_code result")).toBeTruthy();
    expect(document.body.textContent).toContain("1 malformed lines skipped");
    expect(screen.getByRole("link", { name: /OPEN RAW JSONL/ }).getAttribute("href"))
      .toBe("/api/transcript/task__model__raw__r1__20260101-000000");
  });

  it("filters tool events and searches their full JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSONL, { status: 200 })));
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);
    await screen.findByText("LLM CALL 1");

    fireEvent.click(screen.getByRole("button", { name: "TOOLS 2" }));
    expect(screen.queryByText("LLM CALL 1")).toBeNull();
    expect(screen.getByText("TOOL_RESULT")).toBeTruthy();
    expect(screen.getByText("TOOL_ERROR")).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/message, tool, code/), { target: { value: "kaboom" } });
    await waitFor(() => expect(screen.queryByText("TOOL_RESULT")).toBeNull());
    expect(screen.getByText("TOOL_ERROR")).toBeTruthy();
  });

  it("renders a sidecar screenshot from image_ref, preferring it over inline base64", async () => {
    const runId = "task__model__raw__r1__20260101-000000";
    const events = [
      // image_ref present: resolve to the per-run screenshots route, ignore the
      // stale inline base64 that the new format no longer relies on.
      { ts: "2026-01-01T00:00:02Z", type: "tool_result", tool_call_id: "call-1", name: "get_screenshot_of_window_as_image", has_image: true, image_ref: "screenshots/shot-abcdef.png", image_b64: PIXEL },
    ];
    const jsonl = events.map((event) => JSON.stringify(event)).join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(jsonl, { status: 200 })));
    render(<FullTranscriptInspector runId={runId} />);

    const img = await screen.findByAltText("get_screenshot_of_window_as_image result");
    expect(img.getAttribute("src")).toBe(`/api/screenshots/${runId}/shot-abcdef.png`);
    expect(img.getAttribute("src")).not.toContain("data:image");
  });

  it("resolves bb-image markers in llm_call message history to sidecar URLs", async () => {
    const runId = "task__model__raw__r1__20260101-000000";
    const events = [
      {
        ts: "2026-01-01T00:00:01Z", type: "llm_call", call_index: 1,
        provider_type: "OpenRouterProvider", duration_s: 1.0,
        request: {
          messages: [
            // New format: the stripped message history references the sidecar
            // instead of inlining a data URL.
            { role: "user", content: [{ type: "image_url", image_url: { url: "bb-image:screenshots/shot-abcdef.png" } }] },
          ],
          tools: [],
        },
        response: { text: null, tool_calls: [] },
        provider_attempts: [],
        error: null,
      },
    ];
    const jsonl = events.map((event) => JSON.stringify(event)).join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(jsonl, { status: 200 })));
    render(<FullTranscriptInspector runId={runId} />);

    const img = await screen.findByAltText("LLM input 1");
    expect(img.getAttribute("src")).toBe(`/api/screenshots/${runId}/shot-abcdef.png`);
  });

  it("shows an actionable missing-transcript state", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Not found", { status: 404 })));
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);
    expect(await screen.findByText("No full transcript was published for this run.")).toBeTruthy();
    // The quiet state stays quiet: no quarantine language for a run that never had one.
    expect(screen.queryByLabelText("Transcript withheld")).toBeNull();
    expect(document.body.textContent).not.toContain("WITHHELD");
    expect(screen.getByRole("link", { name: /OPEN RAW JSONL/ })).toBeTruthy();
  });

  it("announces a transcript withheld by the publish security scan", async () => {
    const marker = { reason: "secret-scan", pattern: "openrouter-api-key", line: 42, excerpt: 'Bearer sk-or-v1-****REDACTED****' };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify(marker), { status: 409, headers: { "Content-Type": "application/json" } }),
    ));
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);

    expect(await screen.findByText("TRANSCRIPT WITHHELD PENDING REVIEW")).toBeTruthy();
    expect(document.body.textContent).toContain("publish security scan");
    expect(screen.getByText("openrouter-api-key")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
    expect(screen.getByText("Bearer sk-or-v1-****REDACTED****")).toBeTruthy();
    // Not the ordinary empty state, and no dead affordances over a file that is not there.
    expect(screen.queryByText("No full transcript was published for this run.")).toBeNull();
    expect(screen.queryByRole("link", { name: /OPEN RAW JSONL/ })).toBeNull();
    expect(screen.queryByPlaceholderText(/message, tool, code/)).toBeNull();
  });

  it("still announces a withheld transcript when the marker is unreadable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{not json", { status: 409 })));
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);

    expect(await screen.findByText("TRANSCRIPT WITHHELD PENDING REVIEW")).toBeTruthy();
    expect(screen.getByText("secret-scan")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBe(2);
  });
});

describe("FullTranscriptInspector readable display", () => {
  const CODE = "import bpy\nfor o in bpy.data.objects:\n    o.select_set(True)";
  const TRACE = "Traceback (most recent call last):\n  File \"<runner>\\.runner\\addon\\mcp_to_blender_server.py\", line 230, in _execute_code\n" +
    "    exec(code, namespace)\nNameError: name 'A' is not defined\n" + "  frame\n".repeat(20);
  const events = [
    { ts: "2026-01-01T00:00:01Z", type: "tool_call", name: "execute_blender_code", arguments: { code: CODE } },
    { ts: "2026-01-01T00:00:02Z", type: "tool_result", name: "execute_blender_code",
      text: JSON.stringify({ status: "error", message: TRACE }) },
  ];

  it("shows code with real line breaks, the error styled, placeholders as pills, long blocks collapsed with a size note", async () => {
    const jsonl = events.map((e) => JSON.stringify(e)).join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(jsonl, { status: 200 })));
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);
    await screen.findAllByText("TOOL_RESULT");

    const code = document.querySelector(".tb-code code");
    expect(code?.textContent).toBe(CODE);
    expect(code?.textContent).toContain("\n");
    // The readable blocks carry no escape soup (only the RAW EVENT JSON view stays raw).
    for (const block of document.querySelectorAll(".tb")) expect(block.textContent).not.toContain("\\n");

    const error = document.querySelector(".tb-error");
    expect(error).toBeTruthy();
    expect(error?.textContent).toContain("NameError: name 'A' is not defined");

    const pill = document.querySelector(".redacted-pill");
    expect(pill?.textContent).toBe("<runner>");
    expect(pill?.getAttribute("title")).toBe("removed for privacy");

    const long = document.querySelector("details.tb-long") as HTMLDetailsElement | null;
    expect(long).toBeTruthy();
    expect(long?.open).toBe(false);
    expect(long?.querySelector("summary")?.textContent).toMatch(/\d+ lines · [\d.]+ (B|KB)/);
    expect(screen.getAllByText("ERROR").length).toBeGreaterThan(0);
  });

  it("pages huge transcripts: 100 events first, then the next page or all on request", async () => {
    const many = Array.from({ length: 230 }, (_, i) =>
      JSON.stringify({ ts: "2026-01-01T00:00:01Z", type: "assistant", text: "turn " + i })).join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(many, { status: 200 })));
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);
    expect(await screen.findByText("100 OF 230 SHOWN")).toBeTruthy();
    expect(document.querySelectorAll(".txi-event")).toHaveLength(100);
    fireEvent.click(screen.getByRole("button", { name: "SHOW NEXT 100" }));
    expect(screen.getByText("200 OF 230 SHOWN")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "SHOW ALL (230)" }));
    expect(screen.getByText("230 OF 230 SHOWN")).toBeTruthy();
  }, 30_000);

  it("words a privacy withholding as personal information, not a credential", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ reason: "privacy-scan", pattern: "user-profile-path", line: 3, excerpt: "[user-profile-path, 18 chars]" }),
      { status: 409 })));
    render(<FullTranscriptInspector runId="task__model__raw__r1__20260101-000000" />);
    expect(await screen.findByText("TRANSCRIPT WITHHELD PENDING REVIEW")).toBeTruthy();
    expect(document.body.textContent).toContain("found personal information it could not remove");
    expect(document.body.textContent).not.toContain("possible credential");
  });
});
