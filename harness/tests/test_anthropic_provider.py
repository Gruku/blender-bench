# User intent: prove the direct-Anthropic provider is a drop-in for the
# OpenRouter one — translation, thinking replay, effort mapping, retries,
# wire records and redaction — without ever calling the real (paid) API.
import asyncio
import json
from pathlib import Path

import httpx2
import pytest

from blenderbench.artifacts import TranscriptWriter
from blenderbench.mcp_client import ToolResult
from blenderbench.providers import anthropic as anth
from blenderbench.providers import sdk_base
from blenderbench.providers.anthropic import (
    AnthropicProvider, api_model_id, thinking_params, to_anthropic)
from blenderbench.providers.base import MAX_ATTEMPTS, ProviderError, recorded_chat
from blenderbench.runners.raw import Budget, RawRunner

KEY = "fake-anthropic-test-secret-key-value"
TOOLS = [{"type": "function", "function": {
    "name": "execute_blender_code", "description": "Run Python in Blender",
    "parameters": {"type": "object", "properties": {"code": {"type": "string"}}}}}]


# --- fake Messages API -------------------------------------------------------

def _sse(events: list[dict]) -> bytes:
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n"
                   for e in events).encode()


def message_events(blocks: list[dict], stop_reason: str = "end_turn",
                   usage: dict | None = None, model: str = "claude-sonnet-5") -> list[dict]:
    """The SSE event sequence the API streams for a message of ``blocks``."""
    usage = usage or {"input_tokens": 10, "output_tokens": 5,
                      "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
    start_usage = {**usage, "output_tokens": 1}
    events = [{"type": "message_start", "message": {
        "id": "msg_1", "type": "message", "role": "assistant", "model": model,
        "content": [], "stop_reason": None, "stop_sequence": None,
        "usage": start_usage}}]
    for i, block in enumerate(blocks):
        kind = block["type"]
        if kind == "text":
            events += [{"type": "content_block_start", "index": i,
                        "content_block": {"type": "text", "text": ""}},
                       {"type": "content_block_delta", "index": i,
                        "delta": {"type": "text_delta", "text": block["text"]}}]
        elif kind == "thinking":
            events += [{"type": "content_block_start", "index": i,
                        "content_block": {"type": "thinking", "thinking": "",
                                          "signature": ""}},
                       {"type": "content_block_delta", "index": i,
                        "delta": {"type": "thinking_delta",
                                  "thinking": block["thinking"]}},
                       {"type": "content_block_delta", "index": i,
                        "delta": {"type": "signature_delta",
                                  "signature": block["signature"]}}]
        elif kind == "tool_use":
            events += [{"type": "content_block_start", "index": i,
                        "content_block": {"type": "tool_use", "id": block["id"],
                                          "name": block["name"], "input": {}}},
                       {"type": "content_block_delta", "index": i,
                        "delta": {"type": "input_json_delta",
                                  "partial_json": json.dumps(block["input"])}}]
        events.append({"type": "content_block_stop", "index": i})
    events += [{"type": "message_delta",
                "delta": {"stop_reason": stop_reason, "stop_sequence": None},
                "usage": {"output_tokens": usage["output_tokens"]}},
               {"type": "message_stop"}]
    return events


def ok(events, headers=None):
    return httpx2.Response(200, content=_sse(events),
                           headers={"content-type": "text/event-stream",
                                    **(headers or {})})


def api_error(status, error_type, message="nope", headers=None):
    return httpx2.Response(status, json={"type": "error", "error": {
        "type": error_type, "message": message}}, headers=headers or {})


class FakeAPI:
    """Serves queued responses (or raises queued exceptions) and keeps every
    request body so tests can assert on the exact wire payload."""

    def __init__(self, *responses):
        self._queue = list(responses)
        self.bodies: list[dict] = []
        self.requests: list[httpx2.Request] = []

    def __call__(self, request: httpx2.Request):
        self.requests.append(request)
        self.bodies.append(json.loads(request.content))
        item = self._queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    @property
    def transport(self):
        return httpx2.MockTransport(self)


def provider(api: FakeAPI, model="anthropic/claude-sonnet-5", **kw):
    kw.setdefault("backoff_s", 0.0)
    return AnthropicProvider(model=model, api_key=KEY, transport=api.transport, **kw)


@pytest.fixture
def no_sleep(monkeypatch):
    waits: list[float] = []

    async def fake_sleep(seconds):
        waits.append(seconds)

    monkeypatch.setattr(sdk_base.asyncio, "sleep", fake_sleep)
    return waits


# --- model ids and effort mapping -------------------------------------------

@pytest.mark.parametrize("model,expected", [
    ("anthropic/claude-opus-4.8", "claude-opus-4-8"),
    ("anthropic/claude-haiku-4.5", "claude-haiku-4-5"),
    ("anthropic/claude-sonnet-5", "claude-sonnet-5"),
    ("anthropic/claude-fable-5", "claude-fable-5"),
    ("anthropic/claude-opus-5.5", "claude-opus-5-5"),
    ("anthropic/claude-opus-5.6", "claude-opus-5-6"),
    ("anthropic/claude-sonnet-5.6", "claude-sonnet-5-6"),
])
def test_api_model_id_strips_prefix_and_dashes_dots(model, expected):
    assert api_model_id(model) == expected


def test_every_anthropic_contestant_has_a_known_profile():
    import yaml
    path = Path(__file__).resolve().parents[1] / "contestants.yaml"
    models = {c["model"] for c in yaml.safe_load(path.read_text("utf-8"))["contestants"]
              if c["model"].startswith("anthropic/")}
    assert sorted(m for m in models if api_model_id(m) not in anth._PROFILES) == []


@pytest.mark.parametrize("model,reasoning,expected", [
    # Adaptive-by-default families: effort -> adaptive + output_config.effort.
    ("claude-sonnet-5", {"effort": "high"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "high"}}),
    ("claude-fable-5", {"effort": "medium"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "medium"}}),
    ("claude-opus-5", {"effort": "xhigh"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "xhigh"}}),
    ("claude-opus-5-5", {"effort": "max"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "max"}}),
    ("claude-opus-5-6", {"effort": "xhigh"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "xhigh"}}),
    ("claude-sonnet-5-6", {"effort": "medium"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "medium"}}),
    # No reasoning: adaptive-default models get their default spelled out
    # (equivalent to omission) so summaries show; opt-in models get nothing.
    ("claude-sonnet-5", None, {"thinking": {"type": "adaptive", "display": "summarized"}}),
    ("claude-opus-4-8", None, {}),
    ("claude-haiku-4-5", None, {}),
    # Opt-in adaptive (Opus 4.8/4.7).
    ("claude-opus-4-8", {"effort": "medium"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "medium"}}),
    # "minimal" is not an API effort: sent as "low".
    ("claude-sonnet-5", {"effort": "minimal"},
     {"thinking": {"type": "adaptive", "display": "summarized"},
      "output_config": {"effort": "low"}}),
    # A level the model lacks steps DOWN, never up; no display on 4.6.
    ("claude-opus-4-6", {"effort": "xhigh"},
     {"thinking": {"type": "adaptive"}, "output_config": {"effort": "high"}}),
    # Haiku 4.5: manual budget, OpenRouter's rule clamp(64000 * ratio, 1024, 128000).
    ("claude-haiku-4-5", {"effort": "xhigh"},
     {"thinking": {"type": "enabled", "budget_tokens": 60800}}),
    ("claude-haiku-4-5", {"effort": "max"},
     {"thinking": {"type": "enabled", "budget_tokens": 60800}}),
    ("claude-haiku-4-5", {"effort": "high"},
     {"thinking": {"type": "enabled", "budget_tokens": 51200}}),
    ("claude-haiku-4-5", {"effort": "medium"},
     {"thinking": {"type": "enabled", "budget_tokens": 32000}}),
    ("claude-haiku-4-5", {"effort": "low"},
     {"thinking": {"type": "enabled", "budget_tokens": 12800}}),
    ("claude-haiku-4-5", {"effort": "minimal"},
     {"thinking": {"type": "enabled", "budget_tokens": 6400}}),
    # Unknown model: current request surface, nothing optional.
    ("claude-future-9", {"effort": "high"},
     {"thinking": {"type": "adaptive"}, "output_config": {"effort": "high"}}),
    ("claude-future-9", None, {}),
])
def test_thinking_params_per_family(model, reasoning, expected):
    assert thinking_params(model, reasoning) == expected


def test_budget_below_max_tokens():
    budget = thinking_params("claude-haiku-4-5", {"effort": "max"})["thinking"]["budget_tokens"]
    assert budget < anth._PROFILES["claude-haiku-4-5"].max_tokens


@pytest.mark.parametrize("reasoning", [{"max_tokens": 5000}, {"effort": "high", "x": 1},
                                       {"effort": "ludicrous"}])
def test_unmappable_reasoning_fails_at_construction(reasoning):
    with pytest.raises(ValueError):
        AnthropicProvider(model="anthropic/claude-sonnet-5", api_key=KEY,
                          reasoning=reasoning)


async def test_request_never_sends_sampling_params_or_tool_choice():
    api = FakeAPI(ok(message_events([{"type": "text", "text": "DONE"}])))
    await provider(api, reasoning={"effort": "low"}).chat(
        [{"role": "user", "content": "hi"}], TOOLS)
    body = api.bodies[0]
    for forbidden in ("temperature", "top_p", "top_k", "tool_choice", "fallbacks"):
        assert forbidden not in body
    assert body["model"] == "claude-sonnet-5"
    assert body["max_tokens"] == 128_000
    assert body["output_config"] == {"effort": "low"}
    assert body["stream"] is True


# --- translation ---------------------------------------------------------------

def test_translation_system_tools_images_and_pairing():
    messages = [
        {"role": "system", "content": "SYS"},
        {"role": "user", "content": "build"},
        {"role": "assistant", "content": "ok", "tool_calls": [
            {"id": "t1", "type": "function", "function": {
                "name": "get_screenshot_of_window_as_image", "arguments": "{}"}},
            {"id": "t2", "type": "function", "function": {
                "name": "execute_blender_code", "arguments": "{\"code\": \"x\"}"}}]},
        {"role": "tool", "tool_call_id": "t1", "content": "shot"},
        {"role": "user", "content": [{"type": "image_url", "image_url": {
            "url": "data:image/png;base64,aGk="}}]},
        {"role": "tool", "tool_call_id": "t2", "content": "executed"},
    ]
    system, out = to_anthropic(messages)
    assert system == [{"type": "text", "text": "SYS"}]
    assert [m["role"] for m in out] == ["user", "assistant", "user"]
    assert out[1]["content"] == [
        {"type": "text", "text": "ok"},
        {"type": "tool_use", "id": "t1", "name": "get_screenshot_of_window_as_image",
         "input": {}},
        {"type": "tool_use", "id": "t2", "name": "execute_blender_code",
         "input": {"code": "x"}}]
    # The screenshot lands INSIDE its tool_result; both results share one turn.
    assert out[2]["content"] == [
        {"type": "tool_result", "tool_use_id": "t1", "content": [
            {"type": "text", "text": "shot"},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                         "data": "aGk="}}]},
        {"type": "tool_result", "tool_use_id": "t2", "content": [
            {"type": "text", "text": "executed"}]}]


def test_consecutive_user_turns_merge_with_tool_results_first():
    _, out = to_anthropic([
        {"role": "user", "content": "a"},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "t1", "type": "function", "function": {"name": "f", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "t1", "content": ""},
        {"role": "user", "content": "nudge"},
    ])
    assert out[-1] == {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "t1"},
        {"type": "text", "text": "nudge"}]}


def test_remote_image_url_becomes_url_source():
    _, out = to_anthropic([{"role": "user", "content": [
        {"type": "text", "text": "look"},
        {"type": "image_url", "image_url": {"url": "https://x/y.png"}}]}])
    assert out[0]["content"][1] == {"type": "image",
                                    "source": {"type": "url", "url": "https://x/y.png"}}


async def test_cache_breakpoints_on_system_and_conversation_tail():
    api = FakeAPI(ok(message_events([{"type": "text", "text": "DONE"}])))
    messages = [{"role": "system", "content": "SYS"},
                {"role": "user", "content": "build"}]
    await provider(api).chat(messages, TOOLS)
    body = api.bodies[0]
    assert body["system"] == [{"type": "text", "text": "SYS",
                               "cache_control": {"type": "ephemeral"}}]
    assert body["messages"][-1]["content"][-1]["cache_control"] == {"type": "ephemeral"}
    assert body["tools"] == [{"name": "execute_blender_code",
                              "description": "Run Python in Blender",
                              "input_schema": TOOLS[0]["function"]["parameters"]}]
    # The caller's list is never mutated (the transcript records it as seen).
    assert messages[0]["content"] == "SYS"


# --- response parsing -----------------------------------------------------------

async def test_parses_tool_use_usage_cost_and_progress():
    usage = {"input_tokens": 2, "cache_read_input_tokens": 8431,
             "cache_creation_input_tokens": 417, "output_tokens": 2196}
    api = FakeAPI(ok(message_events([
        {"type": "thinking", "thinking": "plan", "signature": "SIG1"},
        {"type": "text", "text": "Building."},
        {"type": "tool_use", "id": "toolu_1", "name": "execute_blender_code",
         "input": {"code": "import bpy"}},
    ], stop_reason="tool_use", usage=usage)))
    progress = []
    turn = await provider(api, progress_cb=progress.append).chat(
        [{"role": "user", "content": "hi"}], TOOLS)
    assert turn.text == "Building."
    (tc,) = turn.tool_calls
    assert (tc.id, tc.name, tc.arguments) == ("toolu_1", "execute_blender_code",
                                              {"code": "import bpy"})
    assert json.loads(tc.raw_arguments) == {"code": "import bpy"}
    assert tc.parse_error is None
    assert turn.finish_reason == "tool_calls"
    # tokens_in is the whole prompt (OpenRouter's prompt_tokens semantics).
    assert turn.tokens_in == 2 + 8431 + 417
    assert turn.cached_tokens == 8431
    assert turn.tokens_out == 2196
    assert turn.cost_usd == pytest.approx(0.0246927)
    assert turn.provider_content[0] == {"type": "thinking", "thinking": "plan",
                                        "signature": "SIG1"}
    assert progress[-1]["finished"] is True


@pytest.mark.parametrize("stop,expected", [("end_turn", "stop"), ("max_tokens", "length"),
                                           ("tool_use", "tool_calls"),
                                           ("refusal", "refusal")])
async def test_finish_reason_mapping(stop, expected):
    api = FakeAPI(ok(message_events([{"type": "text", "text": "x"}], stop_reason=stop)))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.finish_reason == expected


async def test_truncated_tool_input_is_a_malformed_call():
    api = FakeAPI(ok(message_events([
        {"type": "tool_use", "id": "toolu_1", "name": "execute_blender_code",
         "input": {"code": "import bp"}}], stop_reason="max_tokens")))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    (tc,) = turn.tool_calls
    assert tc.arguments is None
    assert "max_tokens" in tc.parse_error
    assert tc.raw_arguments is not None


async def test_refusal_runs_no_tools_and_is_recorded(tmp_path):
    api = FakeAPI(ok(message_events([
        {"type": "text", "text": "I can't help with that."},
        {"type": "tool_use", "id": "toolu_1", "name": "execute_blender_code",
         "input": {"code": "x"}}], stop_reason="refusal")))
    runner = RawRunner(provider(api), vision=False)
    result = await runner.run("p", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
                              TranscriptWriter(tmp_path / "t.jsonl"))
    assert result.tool_calls == 0
    assert result.status == "refused"
    assert any("refusal" in e for e in result.errors)
    assert not result.done_declared


async def test_unpriced_model_cost_is_none_not_zero():
    api = FakeAPI(ok(message_events([{"type": "text", "text": "DONE"}],
                                    model="claude-future-9")))
    turn = await provider(api, model="anthropic/claude-future-9").chat(
        [{"role": "user", "content": "hi"}], [])
    assert turn.cost_usd is None
    assert turn.tokens_out == 5


async def test_non_streaming_path():
    message = {"id": "msg_1", "type": "message", "role": "assistant",
               "model": "claude-sonnet-5", "stop_reason": "end_turn",
               "stop_sequence": None,
               "content": [{"type": "text", "text": "DONE"}],
               "usage": {"input_tokens": 3, "output_tokens": 1}}
    api = FakeAPI(httpx2.Response(200, json=message))
    turn = await provider(api, stream=False).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert "stream" not in api.bodies[0]


# --- thinking round-trip through the real runner ----------------------------------

class FakeMCP:
    async def list_tools_openai(self):
        return TOOLS + [{"type": "function", "function": {
            "name": "get_screenshot_of_window_as_image", "description": "shot",
            "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        if name == "get_screenshot_of_window_as_image":
            return ToolResult(text="ok", image_b64="aGk=", is_error=False)
        return ToolResult(text="executed", image_b64=None, is_error=False)


async def test_thinking_blocks_replay_verbatim_and_history_is_append_only(tmp_path):
    turn1 = [{"type": "thinking", "thinking": "", "signature": "SIG-A"},
             {"type": "tool_use", "id": "toolu_1", "name": "execute_blender_code",
              "input": {"code": "x"}},
             {"type": "tool_use", "id": "toolu_2",
              "name": "get_screenshot_of_window_as_image", "input": {}}]
    turn2 = [{"type": "thinking", "thinking": "looks right", "signature": "SIG-B"},
             {"type": "text", "text": "DONE"}]
    api = FakeAPI(ok(message_events(turn1, stop_reason="tool_use")),
                  ok(message_events(turn2)))
    runner = RawRunner(provider(api, reasoning={"effort": "high"}), vision=True)
    result = await runner.run("build", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
                              TranscriptWriter(tmp_path / "t.jsonl"))
    assert result.done_declared and result.turns == 2

    first, second = api.bodies
    # Turn 1's native content (empty-text thinking + signature included) is
    # replayed byte-for-byte as the assistant turn of call 2.
    assert second["messages"][1] == {"role": "assistant", "content": turn1}
    # Append-only: call 1's messages are a prefix of call 2's (ignoring the
    # moving cache marker).
    def strip(msgs):
        return json.loads(json.dumps(msgs).replace(
            ', "cache_control": {"type": "ephemeral"}', ""))
    assert strip(second["messages"][:len(first["messages"])]) == strip(first["messages"])
    # Tool results are paired with their tool_use ids; the screenshot sits in
    # its own tool_result.
    results = second["messages"][2]["content"]
    assert [r["tool_use_id"] for r in results] == ["toolu_1", "toolu_2"]
    assert results[1]["content"][1]["source"]["data"] == "aGk="


# --- retries and errors ------------------------------------------------------------

async def test_overloaded_then_ok_retries_honoring_retry_after(no_sleep, tmp_path):
    api = FakeAPI(api_error(529, "overloaded_error", headers={"retry-after": "7"}),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}],
                               [], transcript, 1)
    transcript.close()
    assert turn.text == "DONE"
    assert no_sleep == [7.0]
    event = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))
    attempts = event["provider_attempts"]
    assert [a["attempt"] for a in attempts] == [1, 2]
    assert attempts[0]["response"]["status_code"] == 529
    assert attempts[0]["error"] is not None and attempts[1]["error"] is None


async def test_retry_after_ms_wins(no_sleep):
    api = FakeAPI(api_error(429, "rate_limit_error",
                            headers={"retry-after-ms": "1500", "retry-after": "9"}),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert no_sleep == [1.5]


async def test_retry_ceiling_stops_long_waits(no_sleep):
    api = FakeAPI(api_error(429, "rate_limit_error", headers={"retry-after": "600"}))
    with pytest.raises(ProviderError, match="ceiling"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert no_sleep == []


async def test_gives_up_after_max_attempts(no_sleep):
    api = FakeAPI(*[api_error(500, "api_error") for _ in range(MAX_ATTEMPTS)])
    with pytest.raises(ProviderError, match=f"after {MAX_ATTEMPTS} attempts"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert len(api.bodies) == MAX_ATTEMPTS


@pytest.mark.parametrize("status,kind", [(400, "invalid_request_error"),
                                         (401, "authentication_error"),
                                         (404, "not_found_error")])
async def test_client_errors_are_fatal_without_retry(no_sleep, status, kind):
    api = FakeAPI(api_error(status, kind, message="bad thing"))
    with pytest.raises(ProviderError, match=f"HTTP {status} {kind}: bad thing"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert len(api.bodies) == 1


async def test_mid_stream_overloaded_event_retries(no_sleep):
    broken = message_events([{"type": "text", "text": "partial"}])[:3] + [
        {"type": "error", "error": {"type": "overloaded_error", "message": "busy"}}]
    api = FakeAPI(ok(broken), ok(message_events([{"type": "text", "text": "DONE"}])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert len(api.bodies) == 2


async def test_connection_error_retries(no_sleep):
    api = FakeAPI(httpx2.ConnectError("reset"),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"


async def test_cancellation_is_recorded_and_propagates(tmp_path):
    entered = asyncio.Event()

    async def hang(request):
        entered.set()
        await asyncio.sleep(60)

    p = AnthropicProvider(model="anthropic/claude-sonnet-5", api_key=KEY,
                          transport=httpx2.MockTransport(hang))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    task = asyncio.create_task(recorded_chat(
        p, [{"role": "user", "content": "hi"}], [], transcript, 1))
    await entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    transcript.close()
    event = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))
    assert event["provider_attempts"][0]["error"]["type"].endswith("CancelledError")


# --- wire records and redaction ------------------------------------------------------

async def test_wire_record_redacts_key_and_extracts_screenshots(tmp_path):
    echo = f"x-api-key: {KEY}"
    api = FakeAPI(ok(message_events([{"type": "text", "text": echo}]),
                     headers={"request-id": "req_1", "set-cookie": "secret-cookie"}))
    p = provider(api, reasoning={"effort": "high"})
    messages = [{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,aGk="}}]}]
    transcript = TranscriptWriter(tmp_path / "t.jsonl", media_dir=tmp_path / "screenshots")
    await recorded_chat(p, messages, TOOLS, transcript, 1)
    transcript.close()
    raw = (tmp_path / "t.jsonl").read_text("utf-8")
    assert KEY not in raw
    event = json.loads(raw)
    assert event["provider_type"].endswith("AnthropicProvider")
    (record,) = event["provider_attempts"]
    assert record["provider"] == "anthropic"
    assert record["request"]["url"] == "https://api.anthropic.com/v1/messages"
    assert record["request"]["headers"]["x-api-key"] == "[REDACTED]"
    assert record["response"]["headers"]["set-cookie"] == "[REDACTED]"
    assert record["response"]["headers"]["request-id"] == "req_1"
    wire = json.loads(record["request"]["body"])
    source = wire["messages"][0]["content"][0]["source"]
    # The base64 screenshot is swapped for a sidecar marker in the wire body too.
    assert source["data"].startswith("bb-image:screenshots/")
    assert (tmp_path / source["data"].removeprefix("bb-image:")).is_file()
    assert wire["output_config"] == {"effort": "high"}
    assert "body_base64" not in record["request"]
    response = json.loads(record["response"]["body"])
    assert response["content"][0]["text"] == "x-api-key: [REDACTED]"
    assert event["response"]["provider_content"][0]["type"] == "text"


async def test_error_record_redacts_key_in_error_message(no_sleep, tmp_path):
    api = FakeAPI(api_error(401, "authentication_error", message=f"bad key {KEY}"))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    with pytest.raises(ProviderError) as info:
        await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                            transcript, 1)
    transcript.close()
    assert KEY not in str(info.value)
    assert KEY not in (tmp_path / "t.jsonl").read_text("utf-8")


# --- review fixes ---------------------------------------------------------------

def broken_stream(events: list[dict], exc: Exception):
    """A 200 SSE response whose body dies with ``exc`` after ``events``."""
    async def body():
        yield _sse(events)
        raise exc
    return httpx2.Response(200, content=body(),
                           headers={"content-type": "text/event-stream"})


@pytest.mark.parametrize("exc", [httpx2.ReadError("connection reset"),
                                 httpx2.ReadTimeout("idle"),
                                 httpx2.RemoteProtocolError("peer closed")])
async def test_mid_stream_transport_error_retries_as_provider_error(no_sleep, exc):
    # C1: the SDK raises these raw while iterating the body; they must become a
    # retry (and finally ProviderError), never escape as a crash.
    started = message_events([{"type": "text", "text": "partial"}])[:3]
    api = FakeAPI(broken_stream(started, exc),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert len(api.bodies) == 2


async def test_mid_stream_transport_errors_exhaust_into_provider_error(no_sleep):
    started = message_events([{"type": "text", "text": "partial"}])[:3]
    api = FakeAPI(*[broken_stream(started, httpx2.ReadError("reset"))
                    for _ in range(MAX_ATTEMPTS)])
    with pytest.raises(ProviderError, match="stream interrupted: ReadError"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])


async def test_failed_stream_cost_is_recorded_and_added_to_the_turn(no_sleep, tmp_path):
    # M3: message_start already reported the (billed) input; the attempt
    # records a lower-bound cost, and the turn's cost adds it to the call that
    # succeeded (the money was spent), reported apart as failed_attempts_cost_usd.
    usage = {"input_tokens": 2, "cache_read_input_tokens": 8431,
             "cache_creation_input_tokens": 417, "output_tokens": 2196}
    started = message_events([{"type": "text", "text": "partial"}], usage=usage)[:3]
    done_usage = {"input_tokens": 10, "output_tokens": 5,
                  "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
    api = FakeAPI(broken_stream(started, httpx2.ReadError("reset")),
                  ok(message_events([{"type": "text", "text": "DONE"}], usage=done_usage)))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                               transcript, 1)
    transcript.close()
    failed, succeeded = json.loads(
        (tmp_path / "t.jsonl").read_text("utf-8"))["provider_attempts"]
    # Input buckets as of message_start; output = the 1 token reported there.
    assert failed["partial_usage"]["cache_read_input_tokens"] == 8431
    assert failed["partial_usage"]["output_tokens"] == 1
    expected = (2 * 2 + 8431 * 0.20 + 417 * 2.50 + 1 * 10) / 1e6
    assert failed["lower_bound_cost_usd"] == pytest.approx(expected)
    assert failed["failed_attempt_cost_usd"] == pytest.approx(expected)
    assert failed["failed_attempt_cost_basis"] == "partial_usage"
    assert "lower_bound_cost_usd" not in succeeded
    assert "failed_attempt_cost_usd" not in succeeded
    assert turn.failed_attempts_cost_usd == pytest.approx(expected)
    assert turn.cost_usd == pytest.approx((10 * 2 + 5 * 10) / 1e6 + expected)


async def test_failure_before_message_start_records_no_partial_cost(no_sleep, tmp_path):
    api = FakeAPI(api_error(529, "overloaded_error"),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                        transcript, 1)
    transcript.close()
    failed = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))["provider_attempts"][0]
    assert "lower_bound_cost_usd" not in failed


@pytest.mark.parametrize("geo", ["not_available", "global"])
async def test_realistic_wire_usage_is_priced(geo):
    # M1: usage as the API sends it, with service_tier and inference_geo set.
    usage = {"input_tokens": 10, "cache_read_input_tokens": 5584,
             "cache_creation_input_tokens": 466, "output_tokens": 333,
             "service_tier": "standard", "inference_geo": geo}
    api = FakeAPI(ok(message_events([{"type": "text", "text": "DONE"}], usage=usage,
                                    model="claude-haiku-4-5")))
    turn = await provider(api, model="anthropic/claude-haiku-4.5").chat(
        [{"role": "user", "content": "hi"}], [])
    # The OpenRouter-billed figure for this exact usage (see test_pricing).
    assert turn.cost_usd == pytest.approx(0.0028159)


@pytest.mark.parametrize("stop", ["max_tokens", "model_context_window_exceeded"])
async def test_only_the_trailing_tool_call_is_truncated(stop):
    # C2 + C3: earlier complete calls stay runnable; only a tool_use that is
    # the final block of a truncated message is flagged.
    api = FakeAPI(ok(message_events([
        {"type": "tool_use", "id": "toolu_1", "name": "execute_blender_code",
         "input": {"code": "a = 1"}},
        {"type": "tool_use", "id": "toolu_2", "name": "execute_blender_code",
         "input": {"code": "import bp"}}], stop_reason=stop)))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    first, last = turn.tool_calls
    assert first.parse_error is None and first.arguments == {"code": "a = 1"}
    assert last.arguments is None and stop in last.parse_error
    assert turn.finish_reason == "length"


async def test_truncation_after_text_leaves_complete_tool_calls_alone():
    api = FakeAPI(ok(message_events([
        {"type": "tool_use", "id": "toolu_1", "name": "execute_blender_code",
         "input": {"code": "a = 1"}},
        {"type": "text", "text": "and then I will"}], stop_reason="max_tokens")))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    (tc,) = turn.tool_calls
    assert tc.parse_error is None


async def test_env_custom_headers_never_reach_the_wire(monkeypatch):
    # C6: the SDK would merge ANTHROPIC_CUSTOM_HEADERS into every request.
    monkeypatch.setenv("ANTHROPIC_CUSTOM_HEADERS",
                       "anthropic-version: 1999-01-01\nanthropic-beta: surprise")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "stray-token")
    api = FakeAPI(ok(message_events([{"type": "text", "text": "DONE"}])))
    await provider(api).chat([{"role": "user", "content": "hi"}], [])
    headers = api.requests[0].headers
    assert headers["anthropic-version"] == "2023-06-01"
    assert "anthropic-beta" not in headers
    assert "authorization" not in headers
    assert headers["x-api-key"] == KEY


def test_haiku_5_5_profile_is_adaptive_and_priced():
    assert anth._PROFILES["claude-haiku-5-5"].max_tokens == 128_000
    assert thinking_params("claude-haiku-5-5", {"effort": "max"}) == {
        "thinking": {"type": "adaptive", "display": "summarized"},
        "output_config": {"effort": "max"}}
    from blenderbench.providers.pricing import has_anthropic_price
    # Priced since cd3dc84 (two rate cards by prompt length; see pricing.py).
    assert has_anthropic_price("claude-haiku-5-5")



async def test_completed_call_without_usage_is_cost_unknown_not_free():
    # Review M1: a successful response that reports no usage was still billed.
    message = {"id": "msg_1", "type": "message", "role": "assistant",
               "model": "claude-sonnet-5", "stop_reason": "end_turn",
               "stop_sequence": None, "content": [{"type": "text", "text": "DONE"}]}
    api = FakeAPI(httpx2.Response(200, json=message))
    turn = await provider(api, stream=False).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert turn.cost_usd is None and turn.cost_unknown is True


# --- transport-failed attempts are billed (spend-cap ledger work) -----------------

PRIOR_USAGE = {"input_tokens": 100, "cache_read_input_tokens": 5000,
               "cache_creation_input_tokens": 0, "output_tokens": 50}


async def _attempt_records(path):
    return json.loads(path.read_text("utf-8").splitlines()[-1])["provider_attempts"]


async def test_stream_broken_before_usage_is_priced_from_the_previous_prompt(no_sleep, tmp_path):
    # The stream opened (the vendor accepted and read the prompt) but died before message_start: no usage
    # reported, so the previous call's prompt is priced as input only.
    api = FakeAPI(ok(message_events([{"type": "text", "text": "ok"}], usage=PRIOR_USAGE)),
                  broken_stream([], httpx2.ReadError("reset")),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    p = provider(api)
    await p.chat([{"role": "user", "content": "hi"}], [])
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(p, [{"role": "user", "content": "again"}], [], transcript, 2)
    transcript.close()
    estimate = (100 * 2 + 5000 * 0.20) / 1e6  # input + cache read; no output
    failed = (await _attempt_records(tmp_path / "t.jsonl"))[0]
    assert failed["failed_attempt_cost_basis"] == "previous_prompt_estimate"
    assert failed["failed_attempt_cost_usd"] == pytest.approx(estimate)
    assert turn.failed_attempts_cost_usd == pytest.approx(estimate)
    assert turn.cost_usd == pytest.approx((10 * 2 + 5 * 10) / 1e6 + estimate)


async def test_first_call_with_no_usage_is_skipped_not_guessed(no_sleep, tmp_path):
    api = FakeAPI(broken_stream([], httpx2.ReadError("reset")),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                               transcript, 1)
    transcript.close()
    failed = (await _attempt_records(tmp_path / "t.jsonl"))[0]
    assert failed["failed_attempt_cost_basis"] == "no_usage" and failed["failed_attempt_cost_usd"] is None
    assert turn.failed_attempts_cost_usd is None
    assert turn.cost_usd == pytest.approx((10 * 2 + 5 * 10) / 1e6)


async def test_a_connection_that_never_opened_costs_nothing(no_sleep, tmp_path):
    api = FakeAPI(ok(message_events([{"type": "text", "text": "ok"}], usage=PRIOR_USAGE)),
                  httpx2.ConnectError("refused"),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    p = provider(api)
    await p.chat([{"role": "user", "content": "hi"}], [])
    turn = await p.chat([{"role": "user", "content": "again"}], [])
    assert turn.failed_attempts_cost_usd is None
    assert turn.cost_usd == pytest.approx((10 * 2 + 5 * 10) / 1e6)


async def test_rejected_http_status_is_not_a_transport_failure(no_sleep, tmp_path):
    api = FakeAPI(ok(message_events([{"type": "text", "text": "ok"}], usage=PRIOR_USAGE)),
                  api_error(529, "overloaded_error"),
                  ok(message_events([{"type": "text", "text": "DONE"}])))
    p = provider(api)
    await p.chat([{"role": "user", "content": "hi"}], [])
    turn = await p.chat([{"role": "user", "content": "again"}], [])
    assert turn.failed_attempts_cost_usd is None


async def test_exhausted_attempts_report_their_cost_on_the_error(no_sleep):
    usage = {"input_tokens": 2, "cache_read_input_tokens": 8431,
             "cache_creation_input_tokens": 417, "output_tokens": 2196}
    started = message_events([{"type": "text", "text": "partial"}], usage=usage)[:3]
    api = FakeAPI(*[broken_stream(started, httpx2.ReadError("reset")) for _ in range(MAX_ATTEMPTS)])
    with pytest.raises(ProviderError) as info:
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    each = (2 * 2 + 8431 * 0.20 + 417 * 2.50 + 1 * 10) / 1e6
    assert info.value.failed_attempts_cost_usd == pytest.approx(MAX_ATTEMPTS * each)
    assert info.value.billed_cost_usd == pytest.approx(MAX_ATTEMPTS * each)
