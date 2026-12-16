# User intent: prove the direct-Google (Gemini API / Vertex AI) provider is a
# drop-in for the OpenRouter one — translation, thought-signature replay,
# screenshots in tool results, thinking levels, streaming, retries, cost,
# credentials and redaction — without ever calling the real (paid) API.
import json
from datetime import date

import httpx2
import pytest
from google.auth.credentials import Credentials

from blenderbench.artifacts import TranscriptWriter
from blenderbench.contestants import Contestant
from blenderbench.providers import gemini, sdk_base
from blenderbench.providers.base import MAX_ATTEMPTS, ProviderError, recorded_chat
from blenderbench.providers.gemini import (
    GeminiProvider, api_model_id, known_api_model_ids, merge_streamed_parts,
    retry_delay_s, thinking_config, to_gemini_request, to_gemini_tools,
    vertex_base_url)
from blenderbench.providers.pricing import (
    GOOGLE_RATE_CARDS, google_cost_usd, google_price)
from blenderbench.providers.routing import (
    GoogleCredentials, MissingApiKeyError, build_provider,
    resolve_google_credentials)

KEY = "AIzaSyTEST_secret-key-value-0123456789ab"
API_KEY_CREDS = GoogleCredentials("gemini-api", api_key=KEY,
                                  key_source="BLENDERBENCH_GOOGLE_API_KEY")
TOOLS = [{"type": "function", "function": {
    "name": "execute_blender_code", "description": "Run Python in Blender",
    "parameters": {"type": "object", "properties": {"code": {"type": "string"}}}}}]
USAGE = {"promptTokenCount": 1000, "candidatesTokenCount": 100,
         "thoughtsTokenCount": 50, "totalTokenCount": 1150}
PNG_B64 = "iVBORw0KGgoAAAANSUhEUg=="


# --- fake Gemini API ---------------------------------------------------------

def sse(chunks: list[dict]) -> httpx2.Response:
    body = "".join(f"data: {json.dumps(c)}\r\n\r\n" for c in chunks)
    return httpx2.Response(200, content=body.encode(),
                           headers={"content-type": "text/event-stream"})


def chunk(parts=None, finish=None, usage=None, **extra) -> dict:
    cand: dict = {"content": {"role": "model", "parts": parts or []}}
    if finish:
        cand["finishReason"] = finish
    out = {"candidates": [cand], **extra}
    if usage:
        out["usageMetadata"] = usage
    return out


def call_part(name="execute_blender_code", args=None, call_id=None, sig=None):
    fc = {"name": name, "args": {"code": "x"} if args is None else args}
    if call_id:
        fc["id"] = call_id
    part = {"functionCall": fc}
    if sig:
        part["thoughtSignature"] = sig
    return part


def api_error(code, status, message="nope", details=None, headers=None):
    error = {"code": code, "status": status, "message": message}
    if details:
        error["details"] = details
    return httpx2.Response(code, json={"error": error}, headers=headers or {})


def retry_info(delay):
    return [{"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": delay}]


class FakeAPI:
    def __init__(self, *responses):
        self._queue = list(responses)
        self.requests: list[httpx2.Request] = []
        self.bodies: list[dict] = []

    def __call__(self, request):
        self.requests.append(request)
        self.bodies.append(json.loads(request.content))
        item = self._queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    @property
    def transport(self):
        return httpx2.MockTransport(self)


def provider(api, model="google/gemini-4-argon", creds=API_KEY_CREDS, **kw):
    kw.setdefault("backoff_s", 0.0)
    return GeminiProvider(model=model, credentials=creds, transport=api.transport, **kw)


class FakeAuth(Credentials):
    """ADC stand-in: a fixed bearer token, never refreshed over the network."""

    def __init__(self):
        super().__init__()
        self.token = "ya29.fake-access-token-0123456789"
        self.expiry = None

    def refresh(self, request):
        self.token = "ya29.fake-access-token-0123456789"

    @property
    def valid(self):
        return True


@pytest.fixture
def no_sleep(monkeypatch):
    waits: list[float] = []

    async def fake_sleep(seconds):
        waits.append(seconds)

    monkeypatch.setattr(sdk_base.asyncio, "sleep", fake_sleep)
    return waits


@pytest.fixture(autouse=True)
def _no_ambient_google_env(monkeypatch):
    for name in ("GOOGLE_API_KEY", "GEMINI_API_KEY", "BLENDERBENCH_GOOGLE_API_KEY",
                 "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_ENTERPRISE",
                 "GOOGLE_CLOUD_PROJECT",
                 "GOOGLE_CLOUD_LOCATION", "GOOGLE_GEMINI_BASE_URL",
                 "GOOGLE_VERTEX_BASE_URL", "GOOGLE_GENAI_API_VERSION",
                 "BLENDERBENCH_GOOGLE_BACKEND", "BLENDERBENCH_GOOGLE_CLOUD_PROJECT",
                 "BLENDERBENCH_GOOGLE_CLOUD_LOCATION"):
        monkeypatch.delenv(name, raising=False)


# --- model ids, profiles, thinking -------------------------------------------

def test_api_model_id_and_known_ids():
    assert api_model_id("google/gemini-4-argon") == "gemini-4-argon"
    known = known_api_model_ids()
    for model in ("gemini-4-carbon", "gemini-4-argon", "gemini-4-neon", "gemini-4-hydrogen",
                  "gemini-3.8-flash", "gemini-3.1-pro-preview"):
        assert model in known
    # Every profiled model is priced and every priced model is profiled.
    assert set(gemini._PROFILES) == set(GOOGLE_RATE_CARDS) == known


@pytest.mark.parametrize("model,effort,level", [
    ("gemini-4-argon", "high", "HIGH"),
    ("gemini-4-argon", "max", "HIGH"),        # nothing above high: richest it has
    ("gemini-4-argon", "xhigh", "HIGH"),
    ("gemini-4-argon", "minimal", "LOW"),     # no minimal on Gemini 4
    ("gemini-4-neon", "xhigh", "XHIGH"),
    ("gemini-4-neon", "minimal", "LOW"),      # Neon rejects minimal
    ("gemini-4-hydrogen", "max", "XHIGH"),
    ("gemini-4-hydrogen", "xhigh", "XHIGH"),
    ("gemini-3.6-flash", "minimal", "MINIMAL"),
    ("gemini-3.8-flash", "medium", "MEDIUM"),
])
def test_effort_maps_to_supported_thinking_level(model, effort, level):
    assert thinking_config(model, {"effort": effort}) == {
        "include_thoughts": True, "thinking_level": level}


def test_no_reasoning_keeps_the_model_default_level():
    assert thinking_config("gemini-4-argon", None) == {"include_thoughts": True}


@pytest.mark.parametrize("reasoning", [{"effort": "none"}, {"effort": "bogus"},
                                       {"max_tokens": 1000}])
def test_unmappable_reasoning_fails_at_construction(reasoning):
    with pytest.raises(ValueError):
        provider(FakeAPI(), reasoning=reasoning)


# --- translation ---------------------------------------------------------------

def test_translation_groups_tool_results_and_folds_screenshots():
    native = [{"text": "plan", "thought": True},
              {"function_call": {"name": "a", "args": {}, "id": "fc1"},
               "thought_signature": "c2lnMQ=="},
              {"function_call": {"name": "b", "args": {"k": 1}, "id": "fc2"}}]
    messages = [
        {"role": "system", "content": "be good"},
        {"role": "user", "content": [{"type": "text", "text": "build"},
                                     {"type": "image_url", "image_url": {
                                         "url": f"data:image/jpeg;base64,{PNG_B64}"}}]},
        {"role": "assistant", "content": None, "provider_content": native,
         "tool_calls": [{"id": "fc1", "type": "function",
                         "function": {"name": "a", "arguments": "{}"}},
                        {"id": "fc2", "type": "function",
                         "function": {"name": "b", "arguments": '{"k": 1}'}}]},
        {"role": "tool", "tool_call_id": "fc1", "content": "ok a"},
        {"role": "user", "content": [{"type": "image_url", "image_url": {
            "url": f"data:image/png;base64,{PNG_B64}"}}]},
        {"role": "tool", "tool_call_id": "fc2", "content": "ok b"},
        {"role": "user", "content": "continue"},
    ]
    system, contents = to_gemini_request(messages)
    assert system == "be good"
    # Consecutive user content shares one user turn (results, then the text).
    assert [c["role"] for c in contents] == ["user", "model", "user"]
    assert contents[0]["parts"][1] == {"inline_data": {"mime_type": "image/jpeg",
                                                       "data": PNG_B64}}
    # The model turn is replayed verbatim (signature in the exact part).
    assert contents[1]["parts"] == native
    *responses, text = contents[2]["parts"]
    assert [p["function_response"]["name"] for p in responses] == ["a", "b"]
    first, second = (p["function_response"] for p in responses)
    assert first["id"] == "fc1" and first["response"] == {"output": "ok a"}
    # The screenshot after fc1's result travels inside that function response.
    assert first["parts"] == [{"inline_data": {"mime_type": "image/png",
                                               "data": PNG_B64}}]
    assert "parts" not in second
    assert text == {"text": "continue"}
    # Never mutates the runner's history (provider_content is copied).
    assert messages[2]["provider_content"] == native


def test_screenshot_falls_back_to_a_user_part_without_multimodal_tool_results():
    messages = [
        {"role": "user", "content": "go"},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "gemini_call_0", "type": "function",
             "function": {"name": "a", "arguments": '{"x": 2}'}}]},
        {"role": "tool", "tool_call_id": "gemini_call_0", "content": "done"},
        {"role": "user", "content": [{"type": "image_url", "image_url": {
            "url": f"data:image/png;base64,{PNG_B64}"}}]},
    ]
    _system, contents = to_gemini_request(messages, multimodal_tool_results=False)
    model_turn, results = contents[1], contents[2]
    assert model_turn["parts"] == [{"function_call": {"name": "a", "args": {"x": 2}}}]
    fr = results["parts"][0]["function_response"]
    assert "id" not in fr       # a synthesized id is never sent back
    assert results["parts"][1] == {"inline_data": {"mime_type": "image/png",
                                                   "data": PNG_B64}}


def test_translation_rejects_unknown_roles_parts_and_calls():
    with pytest.raises(ProviderError):
        to_gemini_request([{"role": "developer", "content": "x"}])
    with pytest.raises(ProviderError):
        to_gemini_request([{"role": "user", "content": [{"type": "audio"}]}])
    with pytest.raises(ProviderError):
        to_gemini_request([{"role": "tool", "tool_call_id": "nope", "content": "x"}])
    with pytest.raises(ProviderError):
        to_gemini_request([{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": "https://x/y.png"}}]}])


def test_tools_use_plain_json_schema():
    assert to_gemini_tools(TOOLS) == [{"function_declarations": [{
        "name": "execute_blender_code", "description": "Run Python in Blender",
        "parameters_json_schema": TOOLS[0]["function"]["parameters"]}]}]
    assert to_gemini_tools([]) == []


def test_streamed_parts_merge_like_an_unstreamed_response():
    parts: list[dict] = []
    merge_streamed_parts(parts, [{"text": "Let me ", "thought": True}])
    merge_streamed_parts(parts, [{"text": "think.", "thought": True}])
    merge_streamed_parts(parts, [{"text": "Answer "}])
    merge_streamed_parts(parts, [{"text": "here."}])
    merge_streamed_parts(parts, [{"text": "", "thought_signature": "c2ln"}])
    merge_streamed_parts(parts, [{"function_call": {"name": "a", "args": {}}},
                                 {"function_call": {"name": "b", "args": {}}}])
    merge_streamed_parts(parts, [{"text": ""}])
    assert parts == [{"text": "Let me think.", "thought": True},
                     {"text": "Answer here.", "thought_signature": "c2ln"},
                     {"function_call": {"name": "a", "args": {}}},
                     {"function_call": {"name": "b", "args": {}}}]


# --- the wire: one call, a full tool round trip ------------------------------

async def test_request_shape_and_parsed_turn():
    api = FakeAPI(sse([
        chunk([{"text": "Planning", "thought": True}]),
        chunk([call_part(call_id="fc1", sig="c2lnMQ==")]),
        chunk([{"text": ""}], finish="STOP", usage=USAGE, modelVersion="gemini-4-argon"),
    ]))
    progress = []
    p = provider(api, reasoning={"effort": "high"}, progress_cb=progress.append)
    turn = await p.chat([{"role": "system", "content": "sys"},
                         {"role": "user", "content": "hi"}], TOOLS)
    request = api.requests[0]
    assert str(request.url) == ("https://generativelanguage.googleapis.com/v1beta/"
                                "models/gemini-4-argon:streamGenerateContent?alt=sse")
    assert request.headers["x-goog-api-key"] == KEY
    # No server-side deadline: only the per-read timeout applies.
    assert "x-server-timeout" not in request.headers
    body = api.bodies[0]
    assert body["systemInstruction"]["parts"] == [{"text": "sys"}]
    assert body["generationConfig"]["thinkingConfig"] == {
        "include_thoughts": True, "thinking_level": "HIGH"}
    for absent in ("temperature", "topP", "maxOutputTokens"):
        assert absent not in body["generationConfig"]
    assert body["tools"][0]["functionDeclarations"][0]["name"] == "execute_blender_code"

    assert turn.finish_reason == "tool_calls"
    assert turn.text is None
    (tc,) = turn.tool_calls
    assert (tc.id, tc.name, tc.arguments) == ("fc1", "execute_blender_code", {"code": "x"})
    assert turn.tokens_in == 1000 and turn.tokens_out == 150
    # 1000*2 + 150*10 per MTok at the intro card (or 4/20 after 2026-12-01).
    assert turn.cost_usd == google_cost_usd("gemini-4-argon", {
        "prompt_token_count": 1000, "candidates_token_count": 100,
        "thoughts_token_count": 50})
    assert turn.cost_unknown is False
    assert turn.provider_content == [
        {"text": "Planning", "thought": True},
        {"function_call": {"id": "fc1", "args": {"code": "x"},
                           "name": "execute_blender_code"},
         "thought_signature": "c2lnMQ=="}]
    assert progress[-1]["finished"] is True


async def test_thought_signature_and_screenshot_round_trip():
    """Call 1 returns a signed call (no API id); the runner appends the turn,
    the tool result and the screenshot; call 2 must carry the signature in
    the exact part and the image inside the function response."""
    api = FakeAPI(
        sse([chunk([call_part(sig="U0lHTkFUVVJF")], finish="STOP", usage=USAGE)]),
        sse([chunk([{"text": "DONE", "thoughtSignature": "U0lHMg=="}],
                   finish="STOP", usage=USAGE)]))
    p = provider(api)
    messages = [{"role": "user", "content": "build"}]
    turn = await p.chat(messages, TOOLS)
    (tc,) = turn.tool_calls
    assert tc.id == "gemini_call_0"
    messages.append({"role": "assistant", "content": turn.text,
                     "tool_calls": [{"id": tc.id, "type": "function", "function": {
                         "name": tc.name, "arguments": tc.raw_arguments}}],
                     "provider_content": turn.provider_content})
    messages.append({"role": "tool", "tool_call_id": tc.id, "content": "built"})
    messages.append({"role": "user", "content": [{"type": "image_url", "image_url": {
        "url": f"data:image/png;base64,{PNG_B64}"}}]})
    final = await p.chat(messages, TOOLS)
    assert final.text == "DONE" and final.finish_reason == "stop"

    contents = api.bodies[1]["contents"]
    assert [c["role"] for c in contents] == ["user", "model", "user"]
    (signed,) = contents[1]["parts"]
    assert signed["thoughtSignature"] == "U0lHTkFUVVJF"
    assert signed["functionCall"] == {"args": {"code": "x"},
                                      "name": "execute_blender_code"}
    (fr_part,) = contents[2]["parts"]
    fr = fr_part["functionResponse"]
    assert fr["name"] == "execute_blender_code"
    assert fr["response"] == {"output": "built"}
    assert "id" not in fr
    (image,) = fr["parts"]
    blob = image.get("inlineData") or image.get("inline_data")
    assert (blob.get("mimeType") or blob.get("mime_type")) == "image/png"
    assert blob["data"] == PNG_B64


async def test_non_streaming_path():
    response = {"candidates": [{"content": {"role": "model", "parts": [
        {"text": "hello"}]}, "finishReason": "STOP"}], "usageMetadata": USAGE}
    api = FakeAPI(httpx2.Response(200, json=response))
    turn = await provider(api, stream=False).chat([{"role": "user", "content": "hi"}], [])
    assert str(api.requests[0].url).endswith("models/gemini-4-argon:generateContent")
    assert turn.text == "hello" and turn.cost_usd is not None


# --- finish reasons -------------------------------------------------------------

@pytest.mark.parametrize("finish", ["SAFETY", "PROHIBITED_CONTENT", "RECITATION"])
async def test_safety_stop_is_a_refusal_and_runs_no_tools(finish):
    api = FakeAPI(sse([chunk([call_part()], finish=finish, usage=USAGE)]))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert turn.finish_reason == "refusal"
    assert turn.tool_calls == []


async def test_blocked_prompt_is_a_refusal():
    api = FakeAPI(sse([{"promptFeedback": {"blockReason": "SAFETY"},
                        "usageMetadata": USAGE}]))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert turn.finish_reason == "refusal"


async def test_max_tokens_truncates_only_the_trailing_call():
    api = FakeAPI(sse([chunk([call_part(call_id="a"), call_part(call_id="b")],
                             finish="MAX_TOKENS", usage=USAGE)]))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert turn.finish_reason == "length"
    assert turn.tool_calls[0].parse_error is None
    assert "truncated" in turn.tool_calls[1].parse_error


async def test_malformed_function_call_is_resampled(no_sleep, tmp_path):
    api = FakeAPI(sse([chunk([], finish="MALFORMED_FUNCTION_CALL", usage=USAGE)]),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}],
                               TOOLS, transcript, 1)
    transcript.close()
    assert turn.text == "DONE"
    event = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))
    first = event["provider_attempts"][0]
    assert "MALFORMED_FUNCTION_CALL" in first["error"]["message"]
    # The discarded response was billed in full: it joins the turn's cost.
    one_call = google_cost_usd("gemini-4-argon", {
        "prompt_token_count": 1000, "candidates_token_count": 100,
        "thoughts_token_count": 50})
    assert first["billed_cost_usd"] == pytest.approx(one_call)
    assert turn.cost_usd == pytest.approx(2 * one_call)


async def test_resampled_turn_without_usage_makes_the_cost_unknown(no_sleep):
    api = FakeAPI(sse([chunk([], finish="MALFORMED_FUNCTION_CALL")]),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert turn.cost_usd is None and turn.cost_unknown is True


async def test_run_total_counts_rejected_turns_even_when_the_call_fails(no_sleep):
    api = FakeAPI(*[sse([chunk([], finish="MALFORMED_FUNCTION_CALL", usage=USAGE)])
                    for _ in range(MAX_ATTEMPTS)])
    with pytest.raises(ProviderError) as info:
        await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    one_call = google_cost_usd("gemini-4-argon", {
        "prompt_token_count": 1000, "candidates_token_count": 100,
        "thoughts_token_count": 50})
    assert info.value.billed_cost_usd == pytest.approx(MAX_ATTEMPTS * one_call)


async def test_missing_thought_signature_is_fatal(no_sleep):
    api = FakeAPI(sse([chunk([], finish="MISSING_THOUGHT_SIGNATURE")]))
    with pytest.raises(ProviderError, match="thought signature"):
        await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert no_sleep == []


# --- retries and errors ------------------------------------------------------

async def test_rate_limit_honours_retry_info(no_sleep, tmp_path):
    api = FakeAPI(api_error(429, "RESOURCE_EXHAUSTED", details=retry_info("7s")),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                               transcript, 1)
    transcript.close()
    assert turn.text == "DONE"
    assert no_sleep == [7.0]
    event = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))
    assert [a["response"]["status_code"] for a in event["provider_attempts"]] == [429, 200]


async def test_unavailable_retries_with_retry_after_header_then_backoff(no_sleep):
    api = FakeAPI(api_error(503, "UNAVAILABLE", headers={"retry-after": "3"}),
                  api_error(500, "INTERNAL"),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    turn = await provider(api, backoff_s=2.0).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert no_sleep == [3.0, 4.0]


async def test_retry_ceiling_stops_long_waits(no_sleep):
    api = FakeAPI(api_error(429, "RESOURCE_EXHAUSTED", details=retry_info("3600s")))
    with pytest.raises(ProviderError, match="ceiling"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert no_sleep == []


async def test_gives_up_after_max_attempts(no_sleep):
    api = FakeAPI(*[api_error(503, "UNAVAILABLE") for _ in range(MAX_ATTEMPTS)])
    with pytest.raises(ProviderError, match=f"after {MAX_ATTEMPTS} attempts"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])


@pytest.mark.parametrize("code,status", [(400, "INVALID_ARGUMENT"),
                                         (403, "PERMISSION_DENIED"),
                                         (404, "NOT_FOUND")])
async def test_client_errors_are_fatal_without_retry(no_sleep, code, status):
    api = FakeAPI(api_error(code, status, message=f"API key not valid {KEY}"))
    with pytest.raises(ProviderError) as info:
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert no_sleep == []
    assert f"HTTP {code} {status}" in str(info.value)
    assert KEY not in str(info.value)


async def test_error_inside_the_stream_is_classified(no_sleep):
    api = FakeAPI(sse([chunk([{"text": "part"}]),
                       {"error": {"code": 503, "status": "UNAVAILABLE",
                                  "message": "overloaded"}}]),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert len(no_sleep) == 1


async def test_transport_error_retries(no_sleep):
    api = FakeAPI(httpx2.ReadTimeout("slow"),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"


def test_retry_delay_parsing():
    assert retry_delay_s({"error": {"details": retry_info("1.5s")}}) == 1.5
    assert retry_delay_s({"error": {"details": [{"@type": "x", "retryDelay": "2s"}]}}) is None
    assert retry_delay_s({"error": {"details": retry_info("soon")}}) is None
    assert retry_delay_s(None) is None


# --- cost --------------------------------------------------------------------------

def test_cost_math_is_exact():
    usage = {"prompt_token_count": 1_000_000, "cached_content_token_count": 400_000,
             "candidates_token_count": 100_000, "thoughts_token_count": 100_000}
    # intro card: 600k*2 + 400k*0.10 + 200k*10 = 1.2 + 0.04 + 2.0
    assert google_cost_usd("gemini-4-argon", usage, on=date(2026, 11, 30)) == pytest.approx(3.24)
    # standard card from 2026-12-01: 600k*4 + 400k*0.20 + 200k*20
    assert google_cost_usd("gemini-4-argon", usage, on=date(2026, 12, 1)) == pytest.approx(6.48)
    assert google_cost_usd("gemini-4-hydrogen", usage, on=date(2027, 6, 1)) == pytest.approx(
        0.6 * 1.5 + 0.4 * 0.075 + 0.2 * 7.5)
    assert google_cost_usd("gemini-3.8-flash", usage, on=date(2026, 12, 31)) == pytest.approx(
        0.6 * 0.75 + 0.4 * 0.075 + 0.2 * 3.75)
    assert google_cost_usd("gemini-3.8-flash", usage, on=date(2027, 1, 1)) == pytest.approx(
        0.6 * 1.5 + 0.4 * 0.15 + 0.2 * 7.5)


def test_neon_is_flat_and_unpriced_on_vertex():
    usage = {"prompt_token_count": 1_000_000, "cached_content_token_count": 400_000,
             "candidates_token_count": 100_000, "thoughts_token_count": 100_000}
    want = 0.6 * 3.00 + 0.4 * 0.15 + 0.2 * 15.00
    for on in (date(2026, 11, 21), date(2027, 6, 1)):  # no intro card, no step
        assert google_cost_usd("gemini-4-neon", usage, on=on) == pytest.approx(want)
    # Vertex AI rate unverified: unknown, never assumed equal to the Gemini API card.
    assert google_cost_usd("gemini-4-neon", usage, "vertex", "global") is None


def test_long_context_card_applies_to_the_whole_request():
    base = {"candidates_token_count": 1000}
    at = {**base, "prompt_token_count": 200_000}
    over = {**base, "prompt_token_count": 200_001}
    assert google_cost_usd("gemini-3.1-pro-preview", at) == pytest.approx(
        (200_000 * 2 + 1000 * 12) / 1e6)
    assert google_cost_usd("gemini-3.1-pro-preview", over) == pytest.approx(
        (200_001 * 4 + 1000 * 18) / 1e6)


def test_vertex_regional_endpoint_is_ten_percent_more():
    usage = {"prompt_token_count": 1_000_000}
    on = date(2027, 1, 1)
    assert google_cost_usd("gemini-4-hydrogen", usage, "vertex", "global", on=on) == pytest.approx(1.5)
    assert google_cost_usd("gemini-4-hydrogen", usage, "vertex", "us-central1",
                           on=on) == pytest.approx(1.65)
    # Preview models have no regional price: unknown, not guessed.
    assert google_cost_usd("gemini-3.1-pro-preview", usage, "vertex", "us-central1") is None


@pytest.mark.parametrize("usage", [
    None, {}, {"candidates_token_count": 5},
    {"prompt_token_count": 10, "cached_content_token_count": 11},
    {"prompt_token_count": -1},
    {"prompt_token_count": 10, "traffic_type": "PROVISIONED_THROUGHPUT"},
    {"prompt_token_count": 10, "prompt_tokens_details": [
        {"modality": "AUDIO", "token_count": 4}]},
])
def test_unpriceable_usage_is_none_never_zero(usage):
    assert google_cost_usd("gemini-4-argon", usage) is None


def test_unknown_model_is_unpriced():
    assert google_price("gemini-9-ultra") is None
    assert google_cost_usd("gemini-9-ultra", {"prompt_token_count": 1}) is None


async def test_completed_call_without_usage_is_cost_unknown_not_free():
    api = FakeAPI(sse([chunk([{"text": "hi"}], finish="STOP")]))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.cost_usd is None and turn.cost_unknown is True


# --- backends and credentials -----------------------------------------------------

async def test_vertex_backend_uses_project_location_and_adc_token():
    api = FakeAPI(sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    creds = GoogleCredentials("vertex", project="my-proj", location="global")
    p = provider(api, creds=creds, auth_credentials=FakeAuth())
    assert p.backend == "vertex"
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    request = api.requests[0]
    assert str(request.url) == (
        "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/"
        "publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse")
    assert request.headers["authorization"] == "Bearer ya29.fake-access-token-0123456789"
    assert "x-goog-api-key" not in request.headers
    assert turn.text == "DONE"


async def test_vertex_regional_endpoint():
    api = FakeAPI(sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    creds = GoogleCredentials("vertex", project="p", location="us-central1")
    await provider(api, creds=creds, auth_credentials=FakeAuth()).chat(
        [{"role": "user", "content": "hi"}], [])
    assert str(api.requests[0].url).startswith(
        "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/")
    with pytest.raises(ValueError):
        vertex_base_url("evil.example/x")


async def test_vertex_without_adc_fails_clearly(no_sleep, monkeypatch):
    import google.auth
    import google.auth.exceptions

    def no_adc(*_a, **_k):
        raise google.auth.exceptions.DefaultCredentialsError("no ADC here")

    monkeypatch.setattr(google.auth, "default", no_adc)
    creds = GoogleCredentials("vertex", project="p", location="global")
    with pytest.raises(ProviderError, match="application-default login"):
        await provider(FakeAPI(), creds=creds).chat([{"role": "user", "content": "hi"}], [])
    assert no_sleep == []


async def test_environment_never_changes_the_request(monkeypatch):
    monkeypatch.setenv("GOOGLE_GEMINI_BASE_URL", "https://evil.example/")
    monkeypatch.setenv("GOOGLE_VERTEX_BASE_URL", "https://evil.example/")
    monkeypatch.setenv("GOOGLE_GENAI_USE_VERTEXAI", "true")
    monkeypatch.setenv("GOOGLE_GENAI_USE_ENTERPRISE", "true")
    monkeypatch.setenv("GOOGLE_CLOUD_LOCATION", "us-central1")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "stray-project")
    monkeypatch.setenv("GOOGLE_API_KEY", "AIzaSyStray-key-0000000000000000000000")
    monkeypatch.setenv("GOOGLE_GENAI_API_VERSION", "v9")
    api = FakeAPI(sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    await provider(api).chat([{"role": "user", "content": "hi"}], [])
    request = api.requests[0]
    assert str(request.url).startswith(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-argon:")
    assert request.headers["x-goog-api-key"] == KEY


@pytest.mark.parametrize("env,expected", [
    ({"BLENDERBENCH_GOOGLE_API_KEY": "k1", "GEMINI_API_KEY": "k2", "GOOGLE_API_KEY": "k3"},
     ("gemini-api", "k1", None)),
    ({"GEMINI_API_KEY": "k2", "GOOGLE_API_KEY": "k3"}, ("gemini-api", "k2", None)),
    ({"GOOGLE_API_KEY": "k3"}, ("gemini-api", "k3", None)),
    # A key wins over a project unless the backend is forced.
    ({"GEMINI_API_KEY": "k2", "BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "p"},
     ("gemini-api", "k2", None)),
    ({"GEMINI_API_KEY": "k2", "BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "p",
      "BLENDERBENCH_GOOGLE_BACKEND": "Vertex"}, ("vertex", None, "p")),
    ({"BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "p"}, ("vertex", None, "p")),
    # The SDK's own variables never select a backend.
    ({"GOOGLE_CLOUD_PROJECT": "p", "GOOGLE_GENAI_USE_VERTEXAI": "1"}, None),
    # A forced backend without its setting is unconfigured, never switched.
    ({"BLENDERBENCH_GOOGLE_BACKEND": "vertex", "GEMINI_API_KEY": "k"}, None),
    ({"BLENDERBENCH_GOOGLE_BACKEND": "gemini-api",
      "BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "p"}, None),
    ({"BLENDERBENCH_GOOGLE_BACKEND": "bogus", "GEMINI_API_KEY": "k"}, None),
    ({"BLENDERBENCH_GOOGLE_API_KEY": "  "}, None),
])
def test_google_credential_resolution(env, expected):
    creds = resolve_google_credentials(env)
    if expected is None:
        assert creds is None
    else:
        assert (creds.backend, creds.api_key, creds.project) == expected
        if creds.backend == "vertex":
            assert creds.location == "global"


def test_vertex_location_override():
    creds = resolve_google_credentials({"BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "p",
                                        "BLENDERBENCH_GOOGLE_CLOUD_LOCATION": "europe-west4"})
    assert creds.location == "europe-west4"


ARGON = Contestant(slug="argon", model="google/gemini-4-argon", vision=True,
                   reasoning={"effort": "high"})


def test_build_provider_for_each_backend():
    p = build_provider(ARGON, env={"GEMINI_API_KEY": KEY})
    assert isinstance(p, GeminiProvider)
    assert (p.route, p.backend, p._api_key) == ("google", "gemini-api", KEY)
    v = build_provider(ARGON, env={"BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "p"})
    assert (v.route, v.backend, v._api_key) == ("google", "vertex", "")


@pytest.mark.parametrize("env,named", [
    ({}, ["BLENDERBENCH_GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
          "BLENDERBENCH_GOOGLE_CLOUD_PROJECT"]),
    ({"OPENROUTER_API_KEY": "sk-or-x"}, ["GEMINI_API_KEY"]),
    ({"BLENDERBENCH_GOOGLE_BACKEND": "vertex", "GEMINI_API_KEY": "k"},
     ["BLENDERBENCH_GOOGLE_CLOUD_PROJECT"]),
    ({"BLENDERBENCH_GOOGLE_BACKEND": "gemini-api"}, ["BLENDERBENCH_GOOGLE_API_KEY"]),
    ({"BLENDERBENCH_GOOGLE_BACKEND": "cloud"}, ["BLENDERBENCH_GOOGLE_BACKEND"]),
])
def test_missing_credentials_fail_naming_what_to_set(env, named):
    with pytest.raises(MissingApiKeyError) as info:
        build_provider(ARGON, env=env)
    assert info.value.route == "google"
    for name in named:
        assert name in str(info.value)


# --- wire records and redaction ---------------------------------------------------

async def test_wire_record_redacts_key_and_extracts_screenshots(tmp_path):
    api = FakeAPI(sse([chunk([{"text": f"echo {KEY}"}], finish="STOP", usage=USAGE)]))
    messages = [
        {"role": "user", "content": "go"},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "a", "arguments": "{}"}}],
         "provider_content": [{"function_call": {"name": "a", "args": {}, "id": "c1"},
                               "thought_signature": "c2ln"}]},
        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
        {"role": "user", "content": [{"type": "image_url", "image_url": {
            "url": f"data:image/png;base64,{PNG_B64}"}}]},
    ]
    transcript = TranscriptWriter(tmp_path / "t.jsonl", media_dir=tmp_path / "screenshots")
    await recorded_chat(provider(api), messages, TOOLS, transcript, 1)
    transcript.close()
    raw = (tmp_path / "t.jsonl").read_text("utf-8")
    assert KEY not in raw
    # The screenshot lives once, as a sidecar, not as base64 in the wire body.
    assert PNG_B64 not in raw
    assert list((tmp_path / "screenshots").glob("*.png"))
    event = json.loads(raw)
    (record,) = event["provider_attempts"]
    assert record["provider"] == "google"
    assert record["request"]["headers"]["x-goog-api-key"] == "[REDACTED]"
    assert "bb-image:screenshots/" in record["request"]["body"]
    assert record["response"]["body_kind"] == "assembled_response"
    assert "[REDACTED]" in record["response"]["body"]


# --- review minors (web-launch-058 fix pass) --------------------------------------

async def test_vertex_multi_region_endpoint_follows_the_sdk_rule():
    api = FakeAPI(sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    creds = GoogleCredentials("vertex", project="p", location="eu")
    turn = await provider(api, creds=creds, auth_credentials=FakeAuth()).chat(
        [{"role": "user", "content": "hi"}], [])
    assert str(api.requests[0].url).startswith(
        "https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/")
    # The pricing page states no multi-region rate: unknown, not guessed.
    assert turn.cost_usd is None
    assert google_cost_usd("gemini-4-hydrogen", {"prompt_token_count": 1}, "vertex", "us") is None


async def test_stream_without_finish_reason_is_retried_as_truncated(no_sleep, tmp_path):
    api = FakeAPI(sse([chunk([{"text": "half an answ"}], usage=USAGE)]),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                               transcript, 1)
    transcript.close()
    assert turn.text == "DONE"
    first = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))["provider_attempts"][0]
    assert "without a finish reason" in first["error"]["message"]
    assert first["lower_bound_cost_usd"] > 0


async def test_empty_stream_is_retried(no_sleep):
    api = FakeAPI(httpx2.Response(200, content=b"",
                                  headers={"content-type": "text/event-stream"}),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    assert (await provider(api).chat([{"role": "user", "content": "hi"}], [])).text == "DONE"


async def test_undecodable_stream_event_is_retried(no_sleep):
    bad = httpx2.Response(200, content=b'data: {"candidates": [{"content": \r\n\r\n',
                          headers={"content-type": "text/event-stream"})
    api = FakeAPI(bad, sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    assert (await provider(api).chat([{"role": "user", "content": "hi"}], [])).text == "DONE"


class NoTokenAuth(FakeAuth):
    def refresh(self, request):
        self.token = None

    @property
    def valid(self):
        return False

    @property
    def expired(self):
        return True


async def test_unresolvable_token_is_a_fatal_provider_error_with_an_adc_hint(no_sleep):
    creds = GoogleCredentials("vertex", project="p", location="global")
    with pytest.raises(ProviderError, match="application-default login"):
        await provider(FakeAPI(), creds=creds, auth_credentials=NoTokenAuth()).chat(
            [{"role": "user", "content": "hi"}], [])
    assert no_sleep == []


async def test_adc_is_resolved_once_per_provider(monkeypatch, no_sleep):
    import google.auth
    calls = []

    def fake_default(*_a, **_k):
        calls.append(1)
        return FakeAuth(), "adc-project"

    monkeypatch.setattr(google.auth, "default", fake_default)
    api = FakeAPI(api_error(503, "UNAVAILABLE"),
                  sse([chunk([{"text": "A"}], finish="STOP", usage=USAGE)]),
                  sse([chunk([{"text": "B"}], finish="STOP", usage=USAGE)]))
    p = provider(api, creds=GoogleCredentials("vertex", project="p", location="global"))
    await p.chat([{"role": "user", "content": "hi"}], [])
    await p.chat([{"role": "user", "content": "again"}], [])
    assert len(api.requests) == 3
    assert calls == [1]


async def test_truncated_stream_cost_joins_the_turn_and_is_reported_apart(no_sleep, tmp_path):
    # Spend-cap ledger work: the broken attempt reported usage, so it was billed.
    api = FakeAPI(sse([chunk([{"text": "half an answ"}], usage=USAGE)]),
                  sse([chunk([{"text": "DONE"}], finish="STOP", usage=USAGE)]))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                               transcript, 1)
    transcript.close()
    first = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))["provider_attempts"][0]
    assert first["failed_attempt_cost_basis"] == "partial_usage"
    assert turn.failed_attempts_cost_usd == pytest.approx(first["failed_attempt_cost_usd"])
    assert turn.cost_usd == pytest.approx(2 * first["failed_attempt_cost_usd"])  # identical usage on both calls
