import asyncio
import base64
import json

import httpx
import pytest
import respx

from blenderbench.artifacts import TranscriptWriter
from blenderbench.providers.base import recorded_chat
from blenderbench.providers.openrouter import (
    MAX_ATTEMPTS, OpenRouterProvider, ProviderError)

URL = "https://openrouter.ai/api/v1/chat/completions"

OK_RESPONSE = {
    "choices": [{
        "message": {
            "content": None,
            "tool_calls": [{
                "id": "call_1",
                "type": "function",
                "function": {"name": "execute_blender_code",
                             "arguments": "{\"code\": \"import bpy\"}"},
            }],
        }
    }],
    "usage": {"prompt_tokens": 100, "completion_tokens": 20, "cost": 0.0012},
}


@respx.mock
async def test_chat_parses_tool_calls_and_usage():
    respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="test/model", api_key="k", stream=False)
    turn = await p.chat(
        [{"role": "user", "content": "hi"}],
        [{"type": "function", "function": {"name": "execute_blender_code",
                                           "parameters": {"type": "object"}}}],
    )
    assert turn.tool_calls[0].name == "execute_blender_code"
    assert turn.tool_calls[0].arguments == {"code": "import bpy"}
    assert turn.tool_calls[0].raw_arguments == '{"code": "import bpy"}'
    assert turn.tokens_in == 100
    assert turn.cost_usd == 0.0012


@respx.mock
async def test_call_record_preserves_wire_payload_and_response_but_redacts_secrets(tmp_path):
    route = respx.post(URL).mock(return_value=httpx.Response(
        200, json={**OK_RESPONSE, "provider": "upstream-lab"},
        headers={"x-provider-trace": "trace-123", "set-cookie": "secret-cookie"},
    ))
    p = OpenRouterProvider(model="test/model", api_key="super-secret-key",
                           reasoning={"effort": "high"}, stream=False)
    messages = [{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,aGk="}},
    ]}]
    tools = [{"type": "function", "function": {
        "name": "execute_blender_code",
        "description": "complete schema",
        "parameters": {"type": "object", "properties": {"code": {"type": "string"}}},
    }}]

    transcript = TranscriptWriter(tmp_path / "transcript.jsonl",
                                  media_dir=tmp_path / "screenshots")
    await recorded_chat(p, messages, tools, transcript, 1)
    transcript.close()
    event = json.loads((tmp_path / "transcript.jsonl").read_text(encoding="utf-8"))
    (record,) = event["provider_attempts"]

    wire_request = json.loads(record["request"]["body"])
    # The image data URL in the wire body is replaced by the sidecar marker;
    # everything else round-trips.
    (content,) = wire_request["messages"][0]["content"]
    assert content["image_url"]["url"].startswith("bb-image:screenshots/")
    assert content["image_url"]["url"].endswith(".png")
    assert wire_request["tools"] == tools
    assert wire_request["reasoning"] == {"effort": "high"}
    # body_base64 is dropped in favor of a hash of the original wire bytes.
    assert "body_base64" not in record["request"]
    assert len(record["request"]["body_sha256"]) == 64
    assert json.loads(record["response"]["body"])["provider"] == "upstream-lab"
    assert record["response"]["headers"]["x-provider-trace"] == "trace-123"
    assert record["response"]["headers"]["set-cookie"] == "[REDACTED]"
    assert record["request"]["headers"]["authorization"] == "[REDACTED]"
    assert "super-secret-key" not in json.dumps(record)
    assert route.called


@respx.mock
async def test_recorded_chat_persists_wire_record_in_transcript(tmp_path):
    response = {**OK_RESPONSE, "echo": "Authorization: Bearer never-write-this-key"}
    respx.post(URL).mock(return_value=httpx.Response(200, json=response))
    p = OpenRouterProvider(model="test/model", api_key="never-write-this-key",
                           stream=False)
    transcript = TranscriptWriter(tmp_path / "transcript.jsonl")

    await recorded_chat(
        p, [{"role": "user", "content": "full prompt"}],
        [{"type": "function", "function": {"name": "full_tool"}}],
        transcript, 1)
    transcript.close()

    raw = (tmp_path / "transcript.jsonl").read_text(encoding="utf-8")
    event = json.loads(raw)
    assert event["type"] == "llm_call"
    assert event["request"]["messages"][0]["content"] == "full prompt"
    assert event["request"]["tools"][0]["function"]["name"] == "full_tool"
    assert json.loads(event["provider_attempts"][0]["request"]["body"])["model"] == "test/model"
    recorded_response = event["provider_attempts"][0]["response"]
    assert json.loads(recorded_response["body"])["echo"] == "Authorization: Bearer [REDACTED]"
    decoded = base64.b64decode(recorded_response["body_base64"]).decode()
    assert "never-write-this-key" not in decoded
    assert "never-write-this-key" not in raw


async def test_cancelled_transport_attempt_is_persisted(monkeypatch, tmp_path):
    async def cancelled_post(self, *args, **kwargs):
        raise asyncio.CancelledError("operator cancelled")

    monkeypatch.setattr(httpx.AsyncClient, "post", cancelled_post)
    p = OpenRouterProvider(model="test/model", api_key="secret-key",
                           stream=False)
    transcript = TranscriptWriter(tmp_path / "transcript.jsonl")

    with pytest.raises(asyncio.CancelledError):
        await recorded_chat(
            p, [{"role": "user", "content": "prompt"}], [], transcript, 1)
    transcript.close()

    event = json.loads((tmp_path / "transcript.jsonl").read_text(encoding="utf-8"))
    assert event["error"]["type"] == "asyncio.exceptions.CancelledError"
    (attempt,) = event["provider_attempts"]
    assert attempt["attempt"] == 1
    assert attempt["response"] is None
    assert attempt["error"]["type"] == "asyncio.exceptions.CancelledError"


@respx.mock
async def test_retries_on_429_then_succeeds(tmp_path):
    route = respx.post(URL)
    route.side_effect = [
        httpx.Response(429, json={"error": "rate limited"}),
        httpx.Response(200, json=OK_RESPONSE),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0, stream=False)
    transcript = TranscriptWriter(tmp_path / "transcript.jsonl")
    turn = await recorded_chat(
        p, [{"role": "user", "content": "hi"}], [], transcript, 1)
    transcript.close()
    assert turn.tool_calls
    assert route.call_count == 2
    event = json.loads((tmp_path / "transcript.jsonl").read_text(encoding="utf-8"))
    records = event["provider_attempts"]
    assert [r["attempt"] for r in records] == [1, 2]
    assert [r["response"]["status_code"] for r in records] == [429, 200]
    assert json.loads(records[0]["response"]["body"]) == {"error": "rate limited"}


@respx.mock
async def test_gives_up_after_max_attempts():
    route = respx.post(URL).mock(
        return_value=httpx.Response(500, json={"error": "boom"}))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0, stream=False)
    with pytest.raises(ProviderError, match="after 5 attempts"):
        await p.chat([{"role": "user", "content": "hi"}], [])
    assert route.call_count == MAX_ATTEMPTS


# --- Retry-After. A run that dies on a rate limit the provider told us would
# clear in seconds is the failure this whole path exists to prevent. ---

@pytest.fixture
def sleeps(monkeypatch):
    """Capture retry delays without actually waiting them out."""
    recorded: list[float] = []

    async def fake_sleep(seconds):
        recorded.append(seconds)

    monkeypatch.setattr(
        "blenderbench.providers.openrouter.asyncio.sleep", fake_sleep)
    return recorded


def _rate_limited(retry_after_seconds=None, *, headers=None, mirrored=None):
    """A 429 shaped like OpenRouter's, which reports the wait in the body."""
    metadata: dict = {"provider_name": "Moonshot AI", "is_byok": False}
    if retry_after_seconds is not None:
        metadata["retry_after_seconds"] = retry_after_seconds
    if mirrored is not None:
        metadata["headers"] = mirrored
    return httpx.Response(
        429,
        json={"error": {"message": "Provider returned error",
                        "code": 429, "metadata": metadata}},
        headers=headers or {},
    )


@respx.mock
async def test_honors_retry_after_from_body_metadata(sleeps):
    """The exact shape that killed the kimi-k3 cabin-pond run."""
    route = respx.post(URL)
    route.side_effect = [_rate_limited(17), httpx.Response(200, json=OK_RESPONSE)]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0, stream=False)

    turn = await p.chat([{"role": "user", "content": "hi"}], [])

    assert turn.tool_calls
    assert route.call_count == 2
    # The provider's own number, not the 2.0s backoff that used to give up early.
    assert sleeps == [17]


@respx.mock
async def test_honors_retry_after_mirrored_header(sleeps):
    route = respx.post(URL)
    route.side_effect = [
        _rate_limited(mirrored={"Retry-After": "9"}),
        httpx.Response(200, json=OK_RESPONSE),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0, stream=False)
    await p.chat([{"role": "user", "content": "hi"}], [])
    assert sleeps == [9]


@respx.mock
async def test_falls_back_to_real_retry_after_header(sleeps):
    route = respx.post(URL)
    route.side_effect = [
        httpx.Response(429, json={"error": "rate limited"},
                       headers={"Retry-After": "5"}),
        httpx.Response(200, json=OK_RESPONSE),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0, stream=False)
    await p.chat([{"role": "user", "content": "hi"}], [])
    assert sleeps == [5]


@respx.mock
async def test_falls_back_to_backoff_without_a_hint(sleeps):
    route = respx.post(URL)
    route.side_effect = [
        httpx.Response(429, json={"error": "rate limited"}),
        httpx.Response(500, json={"error": "boom"}),
        httpx.Response(200, json=OK_RESPONSE),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0, stream=False)
    await p.chat([{"role": "user", "content": "hi"}], [])
    assert sleeps == [2.0, 4.0]


@respx.mock
async def test_unparseable_retry_after_falls_back_to_backoff(sleeps):
    route = respx.post(URL)
    route.side_effect = [
        _rate_limited("soon"), httpx.Response(200, json=OK_RESPONSE)]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0, stream=False)
    await p.chat([{"role": "user", "content": "hi"}], [])
    assert sleeps == [2.0]


@respx.mock
async def test_retry_after_beyond_ceiling_gives_up_instead_of_waiting(sleeps):
    """A multi-minute stall must fail fast into salvage, not eat the wall clock."""
    route = respx.post(URL).mock(return_value=_rate_limited(300))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0,
                           retry_ceiling_s=90.0, stream=False)

    with pytest.raises(ProviderError, match="ceiling"):
        await p.chat([{"role": "user", "content": "hi"}], [])

    # Gave up on the first 429 rather than sleeping 300s.
    assert route.call_count == 1
    assert sleeps == []


@respx.mock
async def test_ceiling_is_cumulative_across_attempts(sleeps):
    route = respx.post(URL).mock(return_value=_rate_limited(40))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0,
                           retry_ceiling_s=90.0, stream=False)

    with pytest.raises(ProviderError, match="ceiling"):
        await p.chat([{"role": "user", "content": "hi"}], [])

    # 40 + 40 fits under 90; the third would reach 120, so it stops there.
    assert sleeps == [40, 40]
    assert route.call_count == 3


@respx.mock
async def test_retries_on_any_5xx_then_succeeds():
    """Verify that ANY 5xx status is retryable — 520 was outside the old hardcoded set."""
    route = respx.post(URL)
    route.side_effect = [
        httpx.Response(520, json={"error": "unknown upstream error"}),
        httpx.Response(200, json=OK_RESPONSE),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0, stream=False)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.tool_calls
    assert route.call_count == 2


@respx.mock
async def test_reasoning_included_in_payload():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="test/model", api_key="k",
                           reasoning={"effort": "high"}, stream=False)
    await p.chat([{"role": "user", "content": "hi"}], [])
    body = json.loads(route.calls.last.request.content)
    assert body["reasoning"] == {"effort": "high"}


@respx.mock
async def test_reasoning_absent_when_none():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="test/model", api_key="k", stream=False)
    await p.chat([{"role": "user", "content": "hi"}], [])
    body = json.loads(route.calls.last.request.content)
    assert "reasoning" not in body


@respx.mock
async def test_anthropic_adds_cache_control_breakpoints():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="anthropic/claude-sonnet-5", api_key="k", stream=False)
    messages = [
        {"role": "system", "content": "you are a bot"},
        {"role": "user", "content": "make a cube"},
    ]
    await p.chat(messages, [])
    body = json.loads(route.calls.last.request.content)
    sys_content = body["messages"][0]["content"]
    assert isinstance(sys_content, list)
    assert sys_content[0]["cache_control"] == {"type": "ephemeral"}
    assert sys_content[0]["text"] == "you are a bot"
    last_content = body["messages"][-1]["content"]
    assert isinstance(last_content, list)
    assert last_content[-1]["cache_control"] == {"type": "ephemeral"}
    # caller's messages must not be mutated
    assert messages[0]["content"] == "you are a bot"
    assert messages[-1]["content"] == "make a cube"


@respx.mock
async def test_google_adds_cache_control_breakpoints():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="google/gemini-2.5-pro", api_key="k", stream=False)
    messages = [
        {"role": "system", "content": "you are a bot"},
        {"role": "user", "content": "make a cube"},
    ]
    await p.chat(messages, [])
    body = json.loads(route.calls.last.request.content)
    sys_content = body["messages"][0]["content"]
    assert isinstance(sys_content, list)
    assert sys_content[0]["cache_control"] == {"type": "ephemeral"}
    assert sys_content[0]["text"] == "you are a bot"
    last_content = body["messages"][-1]["content"]
    assert isinstance(last_content, list)
    assert last_content[-1]["cache_control"] == {"type": "ephemeral"}
    # caller's messages must not be mutated
    assert messages[0]["content"] == "you are a bot"
    assert messages[-1]["content"] == "make a cube"


@respx.mock
async def test_non_anthropic_messages_unchanged():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="openai/gpt-5", api_key="k", stream=False)
    messages = [
        {"role": "system", "content": "you are a bot"},
        {"role": "user", "content": "make a cube"},
    ]
    await p.chat(messages, [])
    body = json.loads(route.calls.last.request.content)
    assert body["messages"][0]["content"] == "you are a bot"
    assert body["messages"][-1]["content"] == "make a cube"
    assert "cache_control" not in json.dumps(body["messages"])


@respx.mock
async def test_anthropic_last_message_list_content_gets_breakpoint():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="anthropic/claude-sonnet-5", api_key="k", stream=False)
    messages = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": [{"type": "text", "text": "a"},
                                     {"type": "text", "text": "b"}]},
    ]
    await p.chat(messages, [])
    body = json.loads(route.calls.last.request.content)
    last_content = body["messages"][-1]["content"]
    assert last_content[-1]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in last_content[0]
    # original list element not mutated
    assert "cache_control" not in messages[-1]["content"][-1]


@respx.mock
async def test_anthropic_none_content_last_message_skipped():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="anthropic/claude-sonnet-5", api_key="k", stream=False)
    messages = [
        {"role": "system", "content": "sys"},
        {"role": "assistant", "content": None, "tool_calls": [{"id": "1"}]},
    ]
    await p.chat(messages, [])
    body = json.loads(route.calls.last.request.content)
    # system breakpoint still applied
    assert isinstance(body["messages"][0]["content"], list)
    assert body["messages"][0]["content"][0]["cache_control"] == {"type": "ephemeral"}
    # last message content stays None (skipped)
    assert body["messages"][-1]["content"] is None


@respx.mock
async def test_cached_tokens_parsed_when_present():
    response = {
        "choices": [{"message": {"content": "hi", "tool_calls": []}}],
        "usage": {"prompt_tokens": 100, "completion_tokens": 20, "cost": 0.001,
                  "prompt_tokens_details": {"cached_tokens": 80}},
    }
    respx.post(URL).mock(return_value=httpx.Response(200, json=response))
    p = OpenRouterProvider(model="anthropic/claude-sonnet-5", api_key="k", stream=False)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.cached_tokens == 80


@respx.mock
async def test_cached_tokens_none_when_absent():
    respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="test/model", api_key="k", stream=False)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.cached_tokens is None


@respx.mock
async def test_malformed_tool_arguments_returned_for_retry():
    """Malformed JSON in tool_calls arguments must not raise — the call comes
    back flagged with parse_error so the runner can feed it to the model."""
    bad_response = {
        "choices": [{
            "message": {
                "content": None,
                "tool_calls": [{
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "execute_blender_code",
                                 "arguments": "{not json"},
                }],
            }
        }],
        "usage": {"prompt_tokens": 100, "completion_tokens": 20, "cost": 0.0012},
    }
    respx.post(URL).mock(return_value=httpx.Response(200, json=bad_response))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0, stream=False)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    (tc,) = turn.tool_calls
    assert tc.parse_error
    assert tc.arguments is None
    assert tc.raw_arguments == "{not json"
    assert tc.name == "execute_blender_code"


# --- SSE streaming (the default path). Streaming buys per-chunk idle timeouts
# and live progress; these cover delta reassembly, keepalives, mid-stream error
# chunks, retries on a streamed response, the progress callback, and the
# stream=False escape hatch back to the blocking path. ---

def _sse(*frames, done=True):
    """Encode SSE frames like OpenRouter's. A str frame is a raw line (e.g. a
    ``: OPENROUTER PROCESSING`` keepalive comment); a dict frame is a data
    line. A terminal ``data: [DONE]`` is appended unless ``done=False``."""
    parts: list[str] = []
    for frame in frames:
        parts.append(frame if isinstance(frame, str) else "data: " + json.dumps(frame))
        parts.append("")
    if done:
        parts.extend(["data: [DONE]", ""])
    return ("\n".join(parts) + "\n").encode("utf-8")


def _delta(content=None, tool_calls=None, finish_reason=None, reasoning=None):
    choice: dict = {"index": 0, "delta": {}, "finish_reason": finish_reason}
    if content is not None:
        choice["delta"]["content"] = content
    if reasoning is not None:
        choice["delta"]["reasoning"] = reasoning
    if tool_calls is not None:
        choice["delta"]["tool_calls"] = tool_calls
    return {"choices": [choice]}


def _usage_frame(**usage):
    """A final usage-carrying chunk — OpenRouter sends it with empty choices."""
    return {"choices": [], "usage": usage}


@respx.mock
async def test_stream_assembles_content_tool_calls_and_usage():
    sse = _sse(
        _delta(content="Hello "),
        _delta(content="world"),
        _delta(tool_calls=[{"index": 0, "id": "call_1", "type": "function",
                            "function": {"name": "execute_blender_code",
                                         "arguments": '{"co'}}]),
        _delta(tool_calls=[{"index": 0,
                            "function": {"arguments": 'de": "import bpy"}'}}]),
        _delta(finish_reason="tool_calls"),
        _usage_frame(prompt_tokens=100, completion_tokens=20, cost=0.0012),
    )
    respx.post(URL).mock(return_value=httpx.Response(200, content=sse))
    p = OpenRouterProvider(model="test/model", api_key="k")
    turn = await p.chat(
        [{"role": "user", "content": "hi"}],
        [{"type": "function", "function": {"name": "execute_blender_code"}}])
    assert turn.text == "Hello world"
    assert turn.tool_calls[0].id == "call_1"
    assert turn.tool_calls[0].name == "execute_blender_code"
    assert turn.tool_calls[0].arguments == {"code": "import bpy"}
    assert turn.tokens_in == 100
    assert turn.tokens_out == 20
    assert turn.cost_usd == 0.0012


@respx.mock
async def test_stream_assembles_multiple_tool_calls_by_index():
    """id/name arrive on the first fragment per index; arguments concatenate."""
    sse = _sse(
        _delta(tool_calls=[{"index": 0, "id": "a", "type": "function",
                            "function": {"name": "tool_a", "arguments": '{"x":'}}]),
        _delta(tool_calls=[{"index": 1, "id": "b", "type": "function",
                            "function": {"name": "tool_b", "arguments": '{"y":'}}]),
        _delta(tool_calls=[{"index": 0, "function": {"arguments": "1}"}}]),
        _delta(tool_calls=[{"index": 1, "function": {"arguments": "2}"}}]),
        _delta(finish_reason="tool_calls"),
    )
    respx.post(URL).mock(return_value=httpx.Response(200, content=sse))
    p = OpenRouterProvider(model="test/model", api_key="k")
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert [tc.name for tc in turn.tool_calls] == ["tool_a", "tool_b"]
    assert [tc.id for tc in turn.tool_calls] == ["a", "b"]
    assert turn.tool_calls[0].arguments == {"x": 1}
    assert turn.tool_calls[1].arguments == {"y": 2}


@respx.mock
async def test_stream_ignores_keepalive_comment_lines():
    sse = _sse(
        ": OPENROUTER PROCESSING",
        _delta(content="ok"),
        ": OPENROUTER PROCESSING",
        _usage_frame(completion_tokens=5),
    )
    respx.post(URL).mock(return_value=httpx.Response(200, content=sse))
    p = OpenRouterProvider(model="test/model", api_key="k")
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "ok"
    assert turn.tokens_out == 5


@respx.mock
async def test_stream_no_content_yields_none_text():
    """Empty content deltas assemble to None, matching the non-streaming shape."""
    sse = _sse(_delta(tool_calls=[{"index": 0, "id": "c", "type": "function",
                                   "function": {"name": "t", "arguments": "{}"}}]))
    respx.post(URL).mock(return_value=httpx.Response(200, content=sse))
    p = OpenRouterProvider(model="test/model", api_key="k")
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.text is None
    assert turn.tool_calls[0].name == "t"


@respx.mock
async def test_stream_sets_stream_and_usage_flags_on_request():
    route = respx.post(URL).mock(
        return_value=httpx.Response(200, content=_sse(_delta(content="x"))))
    p = OpenRouterProvider(model="test/model", api_key="k")
    await p.chat([{"role": "user", "content": "hi"}], [])
    body = json.loads(route.calls.last.request.content)
    assert body["stream"] is True
    assert body["usage"] == {"include": True}


@respx.mock
async def test_stream_false_omits_stream_flag_and_parses_json():
    route = respx.post(URL).mock(return_value=httpx.Response(200, json=OK_RESPONSE))
    p = OpenRouterProvider(model="test/model", api_key="k", stream=False)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.tool_calls[0].name == "execute_blender_code"
    assert "stream" not in json.loads(route.calls.last.request.content)


@respx.mock
async def test_stream_midstream_retryable_error_chunk_retries(sleeps):
    route = respx.post(URL)
    route.side_effect = [
        httpx.Response(200, content=_sse(
            {"error": {"code": 429, "message": "rate limited",
                       "metadata": {"retry_after_seconds": 3}}}, done=False)),
        httpx.Response(200, content=_sse(_delta(content="recovered"))),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "recovered"
    assert route.call_count == 2
    # The wait hint inside the error chunk is honored, not the 2.0s backoff.
    assert sleeps == [3]


@respx.mock
async def test_stream_midstream_fatal_error_chunk_raises(sleeps):
    route = respx.post(URL).mock(return_value=httpx.Response(
        200, content=_sse({"error": {"code": 400, "message": "bad request"}},
                          done=False)))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0)
    with pytest.raises(ProviderError, match="stream error"):
        await p.chat([{"role": "user", "content": "hi"}], [])
    assert route.call_count == 1
    assert sleeps == []


@respx.mock
async def test_stream_non_200_honors_retry_after_from_body(sleeps):
    """A 429 on a streamed request: body is read before json, hint honored."""
    route = respx.post(URL)
    route.side_effect = [
        _rate_limited(7),
        httpx.Response(200, content=_sse(_delta(content="ok"))),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "ok"
    assert route.call_count == 2
    assert sleeps == [7]


@respx.mock
async def test_stream_idle_timeout_raises_and_retries(sleeps):
    """A silent read past the timeout raises httpx.ReadTimeout → retry."""
    route = respx.post(URL)
    route.side_effect = [
        httpx.ReadTimeout("idle stall"),
        httpx.Response(200, content=_sse(_delta(content="ok"))),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=2.0)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "ok"
    assert route.call_count == 2
    assert sleeps == [2.0]


@respx.mock
async def test_stream_records_accumulated_sse_text_as_wire_body(tmp_path):
    sse = _sse(_delta(content="hi"), _usage_frame(completion_tokens=3))
    respx.post(URL).mock(return_value=httpx.Response(200, content=sse))
    p = OpenRouterProvider(model="test/model", api_key="secret-key")
    transcript = TranscriptWriter(tmp_path / "transcript.jsonl")
    await recorded_chat(p, [{"role": "user", "content": "hi"}], [], transcript, 1)
    transcript.close()
    event = json.loads((tmp_path / "transcript.jsonl").read_text(encoding="utf-8"))
    (record,) = event["provider_attempts"]
    assert record["response"]["status_code"] == 200
    body = record["response"]["body"]
    assert "data:" in body and "[DONE]" in body
    assert "secret-key" not in json.dumps(record)


@respx.mock
async def test_stream_progress_cb_throttles_and_flushes_on_finish():
    sse = _sse(*[_delta(content=str(i)) for i in range(10)],
               _usage_frame(completion_tokens=42))
    respx.post(URL).mock(return_value=httpx.Response(200, content=sse))
    calls: list[dict] = []
    p = OpenRouterProvider(model="test/model", api_key="k",
                           progress_cb=calls.append)
    await p.chat([{"role": "user", "content": "hi"}], [])
    heartbeats = [c for c in calls if not c["finished"]]
    finishes = [c for c in calls if c["finished"]]
    # 11 chunks collapse to a single throttled heartbeat; the call end flushes.
    assert len(heartbeats) == 1
    assert len(finishes) == 1
    assert calls[-1]["finished"] is True
    assert all(c["started_at"] for c in calls)


@respx.mock
async def test_stream_progress_cb_exception_does_not_kill_call():
    def boom(_payload):
        raise RuntimeError("sink is down")

    respx.post(URL).mock(
        return_value=httpx.Response(200, content=_sse(_delta(content="hi"))))
    p = OpenRouterProvider(model="test/model", api_key="k", progress_cb=boom)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "hi"


# --- Error-inside-200 envelope. OpenRouter sometimes answers a call with a 200
# whose body is {"error": {...}} and no choices (seen padded with ~8 KB of
# whitespace). The old path ran _parse on it → KeyError('choices') → run
# "crash". It must be graded by the inner code like an HTTP error instead. ---

_ERROR_ENVELOPE_500 = {"error": {"message": "Internal Server Error", "code": 500}}
_ERROR_ENVELOPE_400 = {"error": {"message": "bad request", "code": 400}}


@respx.mock
async def test_plain_error_envelope_500_retries_then_gives_up(sleeps):
    route = respx.post(URL).mock(
        return_value=httpx.Response(200, json=_ERROR_ENVELOPE_500))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0,
                           stream=False)
    with pytest.raises(ProviderError, match="error envelope"):
        await p.chat([{"role": "user", "content": "hi"}], [])
    # Graded as a retryable 500 — five attempts, no KeyError.
    assert route.call_count == MAX_ATTEMPTS


@respx.mock
async def test_plain_error_envelope_500_retries_then_recovers():
    route = respx.post(URL)
    route.side_effect = [
        httpx.Response(200, json=_ERROR_ENVELOPE_500),
        httpx.Response(200, json=OK_RESPONSE),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0,
                           stream=False)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.tool_calls[0].name == "execute_blender_code"
    assert route.call_count == 2


@respx.mock
async def test_plain_error_envelope_4xx_is_fatal(sleeps):
    route = respx.post(URL).mock(
        return_value=httpx.Response(200, json=_ERROR_ENVELOPE_400))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0,
                           stream=False)
    with pytest.raises(ProviderError, match="error envelope"):
        await p.chat([{"role": "user", "content": "hi"}], [])
    assert route.call_count == 1
    assert sleeps == []


@respx.mock
async def test_plain_error_envelope_survives_whitespace_padding(sleeps):
    padded = (" " * 4000 + json.dumps(_ERROR_ENVELOPE_400)
              + " " * 4000).encode("utf-8")
    route = respx.post(URL).mock(return_value=httpx.Response(200, content=padded))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0,
                           stream=False)
    with pytest.raises(ProviderError, match="error envelope"):
        await p.chat([{"role": "user", "content": "hi"}], [])
    assert route.call_count == 1


@respx.mock
async def test_stream_non_sse_error_envelope_retries_then_recovers():
    # A stream-requested call answered with a whitespace-padded JSON error body
    # (no SSE frames) must be graded, not assembled into a hollow success.
    padded = (" " * 4000 + json.dumps(_ERROR_ENVELOPE_500)).encode("utf-8")
    route = respx.post(URL)
    route.side_effect = [
        httpx.Response(200, content=padded),
        httpx.Response(200, content=_sse(_delta(content="recovered"))),
    ]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "recovered"
    assert route.call_count == 2


@respx.mock
async def test_stream_non_sse_error_envelope_4xx_is_fatal(sleeps):
    route = respx.post(URL).mock(return_value=httpx.Response(
        200, content=json.dumps(_ERROR_ENVELOPE_400).encode("utf-8")))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0)
    with pytest.raises(ProviderError, match="error envelope"):
        await p.chat([{"role": "user", "content": "hi"}], [])
    assert route.call_count == 1
    assert sleeps == []


# --- finish_reason plumbing. A native max_tokens cut (finish_reason="length")
# is the signal one-shot needs to explain a fence-less completion honestly. ---

@respx.mock
async def test_plain_parses_finish_reason():
    response = {
        "choices": [{"message": {"content": "partial", "tool_calls": []},
                     "finish_reason": "length"}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 2},
    }
    respx.post(URL).mock(return_value=httpx.Response(200, json=response))
    p = OpenRouterProvider(model="test/model", api_key="k", stream=False)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.finish_reason == "length"


@respx.mock
async def test_stream_plumbs_finish_reason_into_record(tmp_path):
    sse = _sse(_delta(content="partial"), _delta(finish_reason="length"),
               _usage_frame(completion_tokens=9))
    respx.post(URL).mock(return_value=httpx.Response(200, content=sse))
    p = OpenRouterProvider(model="test/model", api_key="k")
    transcript = TranscriptWriter(tmp_path / "transcript.jsonl")
    turn = await recorded_chat(
        p, [{"role": "user", "content": "hi"}], [], transcript, 1)
    transcript.close()
    assert turn.finish_reason == "length"
    event = json.loads((tmp_path / "transcript.jsonl").read_text(encoding="utf-8"))
    assert event["response"]["finish_reason"] == "length"


# --- Fail-loud tool-call id. A streamed slot only gets an id if a fragment
# carries one; id=None must never reach the runner (a later tool_result would
# reference tool_call_id=None and corrupt the multi-turn thread). ---

@respx.mock
async def test_stream_tool_call_without_id_retries_then_gives_up(sleeps):
    idless = _sse(
        _delta(tool_calls=[{"index": 0, "type": "function",
                            "function": {"name": "t", "arguments": "{}"}}]),
        _delta(finish_reason="tool_calls"),
    )
    route = respx.post(URL).mock(return_value=httpx.Response(200, content=idless))
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0)
    with pytest.raises(ProviderError, match="without id"):
        await p.chat([{"role": "user", "content": "hi"}], [])
    assert route.call_count == MAX_ATTEMPTS


@respx.mock
async def test_stream_tool_call_without_id_recovers_on_retry():
    idless = _sse(_delta(tool_calls=[{"index": 0, "type": "function",
                                      "function": {"name": "t", "arguments": "{}"}}]))
    good = _sse(_delta(tool_calls=[{"index": 0, "id": "call_1", "type": "function",
                                    "function": {"name": "t", "arguments": "{}"}}]))
    route = respx.post(URL)
    route.side_effect = [httpx.Response(200, content=idless),
                         httpx.Response(200, content=good)]
    p = OpenRouterProvider(model="test/model", api_key="k", backoff_s=0.0)
    turn = await p.chat([{"role": "user", "content": "hi"}], [])
    assert turn.tool_calls[0].id == "call_1"
    assert route.call_count == 2


# --- Live token estimate. Usage only lands on the final chunk, so heartbeats
# approximate completion tokens from accumulated reasoning+content chars / 4. ---

@respx.mock
async def test_stream_heartbeat_carries_token_estimate_before_usage():
    respx.post(URL).mock(return_value=httpx.Response(
        200, content=_sse(_delta(reasoning="y" * 80, content="x" * 40))))
    calls: list[dict] = []
    p = OpenRouterProvider(model="test/model", api_key="k",
                           progress_cb=calls.append)
    await p.chat([{"role": "user", "content": "hi"}], [])
    heartbeats = [c for c in calls if not c["finished"]]
    assert heartbeats
    # (80 reasoning + 40 content) // 4 = 30, with no real usage yet.
    assert heartbeats[-1]["tokens_estimate"] == 30
    assert heartbeats[-1]["tokens_out"] is None
