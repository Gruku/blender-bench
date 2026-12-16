# User intent: prove the direct-OpenAI (Responses API) provider is a drop-in
# for the OpenRouter one — translation, encrypted-reasoning replay, effort
# mapping, streaming, retries, wire records and redaction — without ever
# calling the real (paid) API.
import asyncio
import json
from pathlib import Path

import httpx2
import pytest
import yaml

from blenderbench.artifacts import TranscriptWriter
from blenderbench.mcp_client import ToolResult
from blenderbench.providers import openai as oai
from blenderbench.providers import sdk_base
from blenderbench.providers.base import MAX_ATTEMPTS, ProviderError, recorded_chat
from blenderbench.providers.openai import (
    OpenAIResponsesProvider, api_model_id, effective_effort, reasoning_params,
    to_responses_input, to_responses_tools)
from blenderbench.providers.pricing import has_openai_price
from blenderbench.runners.raw import Budget, RawRunner

KEY = "sk-proj-test_secret-key-value-0123456789abcdef"
TOOLS = [{"type": "function", "function": {
    "name": "execute_blender_code", "description": "Run Python in Blender",
    "parameters": {"type": "object", "properties": {"code": {"type": "string"}}}}}]
USAGE = {"input_tokens": 10, "output_tokens": 5,
         "input_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 0},
         "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 15}


# --- fake Responses API ------------------------------------------------------

def _sse(events: list[dict]) -> bytes:
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n"
                   for e in events).encode()


def text_item(text, item_id="msg_1", phase=None):
    item = {"type": "message", "id": item_id, "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}]}
    if phase:
        item["phase"] = phase
    return item


def call_item(call_id, name="execute_blender_code", arguments='{"code": "x"}',
              item_id=None, status="completed"):
    return {"type": "function_call", "id": item_id or f"fc_{call_id}",
            "call_id": call_id, "name": name, "arguments": arguments,
            "status": status}


def reasoning_item(item_id, blob):
    return {"type": "reasoning", "id": item_id, "summary": [],
            "encrypted_content": blob}


def response_obj(output, status="completed", usage=None, model="gpt-5.6-luna",
                 incomplete=None, error=None, service_tier="default"):
    return {"id": "resp_1", "object": "response", "created_at": 1,
            "model": model, "status": status, "output": output,
            "usage": USAGE if usage is None else usage,
            "incomplete_details": {"reason": incomplete} if incomplete else None,
            "error": error, "service_tier": service_tier, "store": False,
            "tools": [], "parallel_tool_calls": True, "tool_choice": "auto"}


def response_events(output, status="completed", omit_final_output=False, **kw):
    """The SSE event sequence the API streams for a response of ``output``."""
    seq = iter(range(10_000))
    created = response_obj([], status="in_progress", **kw)
    events = [{"type": "response.created", "sequence_number": next(seq),
               "response": created}]
    for i, item in enumerate(output):
        events.append({"type": "response.output_item.added", "sequence_number": next(seq),
                       "output_index": i, "item": {**item, "status": "in_progress"}})
        if item["type"] == "message":
            for part in item["content"]:
                if part["type"] == "output_text":
                    events.append({"type": "response.output_text.delta",
                                   "sequence_number": next(seq), "output_index": i,
                                   "content_index": 0, "item_id": item["id"],
                                   "delta": part["text"], "logprobs": []})
        elif item["type"] == "function_call":
            events.append({"type": "response.function_call_arguments.delta",
                           "sequence_number": next(seq), "output_index": i,
                           "item_id": item["id"], "delta": item["arguments"]})
        events.append({"type": "response.output_item.done", "sequence_number": next(seq),
                       "output_index": i, "item": item})
    final = response_obj([] if omit_final_output else output, status=status, **kw)
    terminal = {"completed": "response.completed", "incomplete": "response.incomplete",
                "failed": "response.failed"}[status]
    events.append({"type": terminal, "sequence_number": next(seq), "response": final})
    return events


def ok(events, headers=None):
    return httpx2.Response(200, content=_sse(events),
                           headers={"content-type": "text/event-stream",
                                    **(headers or {})})


def api_error(status, code=None, message="nope", kind="invalid_request_error",
              headers=None):
    return httpx2.Response(status, json={"error": {
        "type": kind, "code": code, "message": message, "param": None}},
        headers=headers or {})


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


def provider(api: FakeAPI, model="openai/gpt-5.6-luna", **kw):
    kw.setdefault("backoff_s", 0.0)
    return OpenAIResponsesProvider(model=model, api_key=KEY, transport=api.transport, **kw)


@pytest.fixture
def no_sleep(monkeypatch):
    waits: list[float] = []

    async def fake_sleep(seconds):
        waits.append(seconds)

    monkeypatch.setattr(sdk_base.asyncio, "sleep", fake_sleep)
    return waits


@pytest.fixture(autouse=True)
def _no_ambient_openai_env(monkeypatch):
    for name in ("OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID",
                 "OPENAI_CUSTOM_HEADERS", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY"):
        monkeypatch.delenv(name, raising=False)


# --- model ids, profiles, effort mapping ------------------------------------

@pytest.mark.parametrize("model,expected", [
    ("openai/gpt-5.6-luna", "gpt-5.6-luna"),
    ("openai/gpt-6-astra", "gpt-6-astra"),
    ("openai/gpt-6.1-sol", "gpt-6.1-sol"),
    ("openai/gpt-6.2-sol", "gpt-6.2-sol"),
    ("openai/gpt-6.2-astra", "gpt-6.2-astra"),
])
def test_api_model_id_maps_openrouter_ids(model, expected):
    # Every directly served model has the same id on both; ids that differ
    # (e.g. OpenRouter's gpt-5-chat) are unknown and route to OpenRouter.
    assert api_model_id(model) == expected
    assert expected in oai.known_api_model_ids()


def _contestant_models() -> set[str]:
    path = Path(__file__).resolve().parents[1] / "contestants.yaml"
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    return {c["model"] for c in data["contestants"] if c["model"].startswith("openai/")}


def test_every_openai_contestant_is_profiled_and_priced():
    models = _contestant_models()
    assert models, "contestants.yaml has no openai/* contestants to check"
    for model in sorted(models):
        api_id = api_model_id(model)
        assert api_id in oai._PROFILES, model
        assert has_openai_price(api_id), model


@pytest.mark.parametrize("effort,supported,expected", [
    ("high", oai._NONE_TO_MAX, "high"),
    ("max", oai._NONE_TO_MAX, "max"),
    ("xhigh", oai._LOW_TO_MAX, "xhigh"),
    # minimal is unsupported on GPT-5.6/6: it becomes low, never `none`.
    ("minimal", oai._NONE_TO_MAX, "low"),
    ("minimal", oai._LOW_TO_MAX, "low"),
    # Unsupported levels step down, never up.
    ("max", ("low", "medium", "high"), "high"),
    ("xhigh", ("low", "medium", "high", "max"), "high"),
    # Nothing at or below: the lowest reasoning level the model has.
    ("low", ("medium", "high"), "medium"),
    # Undocumented model: passed through for the API to judge.
    ("xhigh", None, "xhigh"),
])
def test_effective_effort(effort, supported, expected):
    assert effective_effort(effort, supported) == expected


def test_reasoning_params_per_family():
    assert reasoning_params("gpt-5.6-luna", None) == {
        "include": ["reasoning.encrypted_content"]}
    assert reasoning_params("gpt-6-astra", {"effort": "minimal"}) == {
        "include": ["reasoning.encrypted_content"], "reasoning": {"effort": "low"}}
    assert reasoning_params("gpt-6-sol", {"effort": "xhigh"})["reasoning"] == {
        "effort": "xhigh"}
    # Non-reasoning models get neither include nor reasoning.
    assert reasoning_params("gpt-4.1", None) == {}
    with pytest.raises(ValueError):
        reasoning_params("gpt-4.1", {"effort": "high"})


@pytest.mark.parametrize("reasoning", [{"effort": "bogus"}, {"max_tokens": 10},
                                       {"effort": "high", "exclude": True}])
def test_unmappable_reasoning_fails_at_construction(reasoning):
    with pytest.raises(ValueError):
        OpenAIResponsesProvider(model="openai/gpt-5.6-luna", api_key=KEY,
                                reasoning=reasoning)


# --- request shape and translation ------------------------------------------

async def test_request_is_stateless_and_sends_no_sampling_params():
    api = FakeAPI(ok(response_events([text_item("DONE")])))
    await provider(api, reasoning={"effort": "high"}).chat(
        [{"role": "user", "content": "hi"}], TOOLS)
    body = api.bodies[0]
    assert body["store"] is False
    assert body["stream"] is True
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["reasoning"] == {"effort": "high"}
    assert body["model"] == "gpt-5.6-luna"
    for absent in ("temperature", "top_p", "tool_choice", "max_output_tokens",
                   "service_tier", "previous_response_id", "instructions"):
        assert absent not in body
    assert body["tools"] == [{"type": "function", "name": "execute_blender_code",
                              "description": "Run Python in Blender",
                              "parameters": TOOLS[0]["function"]["parameters"],
                              "strict": False}]


def test_translation_messages_tools_and_images():
    messages = [
        {"role": "system", "content": "You are in Blender."},
        {"role": "user", "content": [
            {"type": "text", "text": "Build this"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,aGk="}}]},
        {"role": "assistant", "content": "On it.", "tool_calls": [
            {"id": "call_1", "type": "function",
             "function": {"name": "execute_blender_code", "arguments": '{"code": "x"}'}}]},
        {"role": "tool", "tool_call_id": "call_1", "content": "executed"},
        {"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,b2s=",
                                                "detail": "high"}}]},
    ]
    assert to_responses_input(messages) == [
        {"role": "system", "content": [{"type": "input_text", "text": "You are in Blender."}]},
        {"role": "user", "content": [
            {"type": "input_text", "text": "Build this"},
            {"type": "input_image", "image_url": "data:image/png;base64,aGk=",
             "detail": "auto"}]},
        {"role": "assistant", "content": "On it."},
        {"type": "function_call", "call_id": "call_1", "name": "execute_blender_code",
         "arguments": '{"code": "x"}'},
        {"type": "function_call_output", "call_id": "call_1", "output": "executed"},
        # The runner's screenshot stays its own user message, as on OpenRouter.
        {"role": "user", "content": [
            {"type": "input_image", "image_url": "data:image/jpeg;base64,b2s=",
             "detail": "high"}]},
    ]


def test_tool_output_with_parts_keeps_images():
    items = to_responses_input([{"role": "tool", "tool_call_id": "c", "content": [
        {"type": "text", "text": "shot"},
        {"type": "image_url", "image_url": {"url": "https://x/y.png"}}]}])
    assert items == [{"type": "function_call_output", "call_id": "c", "output": [
        {"type": "input_text", "text": "shot"},
        {"type": "input_image", "image_url": "https://x/y.png", "detail": "auto"}]}]


def test_unknown_role_or_part_is_a_provider_error():
    with pytest.raises(ProviderError):
        to_responses_input([{"role": "function", "content": "x"}])
    with pytest.raises(ProviderError):
        to_responses_input([{"role": "user", "content": [{"type": "audio"}]}])


def test_tools_accept_flat_shape_too():
    assert to_responses_tools([{"name": "f"}]) == [
        {"type": "function", "name": "f",
         "parameters": {"type": "object", "properties": {}}, "strict": False}]


# --- parsing ---------------------------------------------------------------

async def test_parses_tool_calls_usage_cost_and_progress():
    usage = {"input_tokens": 12000, "output_tokens": 2196,
             "input_tokens_details": {"cached_tokens": 4000, "cache_write_tokens": 7000,
                                      "cache_write_tokens_details": {
                                          "ttl_30m_tokens": 7000, "ttl_12h_tokens": 0}},
             "output_tokens_details": {"reasoning_tokens": 1500}, "total_tokens": 14196}
    output = [reasoning_item("rs_1", "ENC-1"), text_item("Building.", phase="commentary"),
              call_item("call_1", arguments='{"code": "import bpy"}')]
    api = FakeAPI(ok(response_events(output, usage=usage)))
    progress = []
    turn = await provider(api, progress_cb=progress.append).chat(
        [{"role": "user", "content": "hi"}], TOOLS)
    assert turn.text == "Building."
    (tc,) = turn.tool_calls
    assert (tc.id, tc.name, tc.arguments) == ("call_1", "execute_blender_code",
                                              {"code": "import bpy"})
    assert tc.raw_arguments == '{"code": "import bpy"}'
    assert turn.finish_reason == "tool_calls"
    # input_tokens is already the whole prompt; reasoning is inside output.
    assert turn.tokens_in == 12000
    assert turn.cached_tokens == 4000
    assert turn.tokens_out == 2196
    # gpt-5.6-luna: 1000 ordinary @0.20 + 4000 cached @0.02 + 7000 30m-writes
    # @0.25 + 2196 output @1.20, per MTok.
    assert turn.cost_usd == pytest.approx((1000 * 0.20 + 4000 * 0.02 + 7000 * 0.25
                                           + 2196 * 1.20) / 1e6)
    assert turn.provider_content == output
    assert progress[-1]["finished"] is True


async def test_terminal_event_without_output_uses_streamed_items():
    output = [reasoning_item("rs_1", "ENC"), call_item("call_1")]
    api = FakeAPI(ok(response_events(output, omit_final_output=True)))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert [tc.id for tc in turn.tool_calls] == ["call_1"]
    assert turn.provider_content == output


async def test_incomplete_truncates_only_the_trailing_call():
    output = [call_item("call_1"), call_item("call_2", arguments='{"code": "unfin',
                                             status="incomplete")]
    api = FakeAPI(ok(response_events(output, status="incomplete",
                                     incomplete="max_output_tokens")))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert turn.finish_reason == "length"
    first, second = turn.tool_calls
    assert first.arguments == {"code": "x"} and first.parse_error is None
    assert second.arguments is None
    assert "truncated" in second.parse_error
    assert second.raw_arguments == '{"code": "unfin'


@pytest.mark.parametrize("reason", ["content_filter", "steered"])
async def test_safety_stop_is_a_refusal_and_runs_no_tools(reason):
    api = FakeAPI(ok(response_events([text_item("par"), call_item("c")],
                                     status="incomplete", incomplete=reason)))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    assert turn.finish_reason == "refusal"
    assert turn.tool_calls == []


async def test_malformed_arguments_are_a_parse_error_not_a_crash():
    api = FakeAPI(ok(response_events([call_item("c", arguments="{not json")])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], TOOLS)
    (tc,) = turn.tool_calls
    assert tc.arguments is None and tc.parse_error and tc.raw_arguments == "{not json"


async def test_refusal_runs_no_tools_and_is_recorded(tmp_path):
    refusal = {"type": "message", "id": "msg_r", "role": "assistant",
               "status": "completed",
               "content": [{"type": "refusal", "refusal": "I can't help with that."}]}
    api = FakeAPI(ok(response_events([refusal, call_item("c")])))
    runner = RawRunner(provider(api), vision=False)
    result = await runner.run("p", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
                              TranscriptWriter(tmp_path / "t.jsonl"))
    assert result.tool_calls == 0
    assert result.status == "refused"
    assert any("refusal" in e for e in result.errors)


async def test_unpriced_model_and_nonstandard_tier_cost_none_not_zero():
    api = FakeAPI(ok(response_events([text_item("DONE")], model="gpt-future-9")),
                  ok(response_events([text_item("DONE")], service_tier="flex")))
    turn = await provider(api, model="openai/gpt-future-9").chat(
        [{"role": "user", "content": "hi"}], [])
    assert turn.cost_usd is None and turn.tokens_out == 5
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.cost_usd is None and turn.tokens_out == 5


async def test_non_streaming_path():
    api = FakeAPI(httpx2.Response(200, json=response_obj([text_item("DONE")])))
    turn = await provider(api, stream=False).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert turn.finish_reason == "stop"
    assert "stream" not in api.bodies[0]


# --- encrypted reasoning round-trip through the real runner ------------------

class FakeMCP:
    async def list_tools_openai(self):
        return TOOLS + [{"type": "function", "function": {
            "name": "get_screenshot_of_window_as_image", "description": "shot",
            "parameters": {"type": "object"}}}]

    async def call_tool(self, name, arguments):
        if name == "get_screenshot_of_window_as_image":
            return ToolResult(text="ok", image_b64="aGk=", is_error=False)
        return ToolResult(text="executed", image_b64=None, is_error=False)


async def test_encrypted_reasoning_replays_verbatim_and_history_is_append_only(tmp_path):
    turn1 = [reasoning_item("rs_A", "ENCRYPTED-A"),
             text_item("Building the base.", item_id="msg_A", phase="commentary"),
             call_item("call_1", item_id="fc_1"),
             call_item("call_2", name="get_screenshot_of_window_as_image",
                       arguments="{}", item_id="fc_2")]
    turn2 = [reasoning_item("rs_B", "ENCRYPTED-B"),
             text_item("DONE", item_id="msg_B", phase="final_answer")]
    api = FakeAPI(ok(response_events(turn1)), ok(response_events(turn2)))
    runner = RawRunner(provider(api, reasoning={"effort": "high"}), vision=True)
    result = await runner.run("build", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
                              TranscriptWriter(tmp_path / "t.jsonl"))
    assert result.done_declared and result.turns == 2

    first, second = api.bodies
    # Append-only: call 1's input is a prefix of call 2's.
    n = len(first["input"])
    assert second["input"][:n] == first["input"]
    # Turn 1's output items (encrypted reasoning, phase, ids) come back verbatim.
    assert second["input"][n:n + len(turn1)] == turn1
    rest = second["input"][n + len(turn1):]
    assert [i.get("type") for i in rest[:2]] == ["function_call_output"] * 2
    assert [i["call_id"] for i in rest[:2]] == ["call_1", "call_2"]
    # The screenshot follows as a user image message.
    assert rest[2]["role"] == "user"
    assert rest[2]["content"][-1]["image_url"].endswith("aGk=")
    assert second["include"] == ["reasoning.encrypted_content"]
    assert second["store"] is False


# --- retries and errors ------------------------------------------------------

async def test_rate_limit_then_ok_honors_retry_after(no_sleep, tmp_path):
    api = FakeAPI(api_error(429, "rate_limit_exceeded", kind="requests",
                            headers={"retry-after": "7"}),
                  ok(response_events([text_item("DONE")])))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                               transcript, 1)
    transcript.close()
    assert turn.text == "DONE"
    assert no_sleep == [7.0]
    event = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))
    assert [a["response"]["status_code"] for a in event["provider_attempts"]] == [429, 200]


async def test_retry_after_ms_wins(no_sleep):
    api = FakeAPI(api_error(503, "server_is_overloaded", kind="service_unavailable_error",
                            headers={"retry-after-ms": "1500", "retry-after": "9"}),
                  ok(response_events([text_item("DONE")])))
    await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert no_sleep == [1.5]


async def test_retry_ceiling_stops_long_waits(no_sleep):
    api = FakeAPI(api_error(429, "rate_limit_exceeded", headers={"retry-after": "600"}))
    with pytest.raises(ProviderError, match="ceiling"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert no_sleep == []


async def test_gives_up_after_max_attempts(no_sleep):
    api = FakeAPI(*[api_error(500, "server_error", kind="server_error")
                    for _ in range(MAX_ATTEMPTS)])
    with pytest.raises(ProviderError, match=f"OpenAI failed after {MAX_ATTEMPTS}"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert len(api.bodies) == MAX_ATTEMPTS


@pytest.mark.parametrize("status,code,kind", [
    (400, "invalid_value", "invalid_request_error"),
    (401, "invalid_api_key", "invalid_request_error"),
    (404, "model_not_found", "invalid_request_error"),
    # Billing 429s are state, not throttling: retrying cannot help.
    (429, "insufficient_quota", "insufficient_quota"),
    (429, "credit_balance_exhausted", "insufficient_quota"),
    (429, "project_spend_limit_exceeded", "insufficient_quota"),
])
async def test_client_and_billing_errors_are_fatal_without_retry(no_sleep, status, code, kind):
    api = FakeAPI(api_error(status, code, kind=kind))
    with pytest.raises(ProviderError) as info:
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert len(api.bodies) == 1
    assert f"HTTP {status}" in str(info.value) and code in str(info.value)


@pytest.mark.parametrize("code,retried", [("server_error", True),
                                          ("rate_limit_exceeded", True),
                                          ("invalid_prompt", False)])
async def test_failed_response_retries_only_transient_codes(no_sleep, code, retried):
    failed = ok(response_events([], status="failed",
                                error={"code": code, "message": "boom"}))
    api = FakeAPI(failed, ok(response_events([text_item("DONE")])))
    if retried:
        turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
        assert turn.text == "DONE"
    else:
        with pytest.raises(ProviderError, match=code):
            await provider(api).chat([{"role": "user", "content": "hi"}], [])
        assert len(api.bodies) == 1


async def test_failed_response_cost_is_added_to_the_turn(no_sleep, tmp_path):
    usage = {"input_tokens": 1000, "output_tokens": 100,
             "input_tokens_details": {"cached_tokens": 0}}
    failed = ok(response_events([], status="failed", usage=usage,
                                error={"code": "server_error", "message": "boom"}))
    api = FakeAPI(failed, ok(response_events([text_item("DONE")])))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                               transcript, 1)
    transcript.close()
    event = json.loads((tmp_path / "t.jsonl").read_text("utf-8"))
    bad, good = event["provider_attempts"]
    # A complete failed response is billed exactly per its usage...
    assert bad["billed_usage"] == usage
    assert bad["billed_cost_usd"] == pytest.approx((1000 * 0.20 + 100 * 1.20) / 1e6)
    assert "billed_usage" not in good
    # ...so the turn's cost covers it as well as the successful call.
    assert turn.cost_usd == pytest.approx(
        (1000 * 0.20 + 100 * 1.20 + 10 * 0.20 + 5 * 1.20) / 1e6)
    assert turn.cost_unknown is False


async def test_failed_response_without_usage_makes_the_cost_unknown(no_sleep):
    failed = ok(response_events([], status="failed", usage={},
                                error={"code": "server_error", "message": "boom"}))
    api = FakeAPI(failed, ok(response_events([text_item("DONE")])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.cost_usd is None and turn.cost_unknown is True


async def test_exhausted_failed_responses_carry_their_cost_on_the_error(no_sleep):
    usage = {"input_tokens": 1000, "output_tokens": 100,
             "input_tokens_details": {"cached_tokens": 0}}
    api = FakeAPI(*[ok(response_events([], status="failed", usage=usage,
                                       error={"code": "server_error", "message": "boom"}))
                    for _ in range(MAX_ATTEMPTS)])
    with pytest.raises(ProviderError) as info:
        await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert info.value.billed_cost_usd == pytest.approx(
        MAX_ATTEMPTS * (1000 * 0.20 + 100 * 1.20) / 1e6)
    assert info.value.billed_cost_unknown is False


@pytest.mark.parametrize("code,retried", [("server_error", True),
                                          ("context_length_exceeded", False)])
async def test_error_stream_event(no_sleep, code, retried):
    events = response_events([text_item("x")])[:2] + [
        {"type": "error", "sequence_number": 99, "code": code, "message": "bad",
         "param": None}]
    api = FakeAPI(ok(events), ok(response_events([text_item("DONE")])))
    if retried:
        turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
        assert turn.text == "DONE"
    else:
        with pytest.raises(ProviderError, match=code):
            await provider(api).chat([{"role": "user", "content": "hi"}], [])


async def test_sse_error_envelope_is_classified(no_sleep):
    # An event whose payload carries an `error` object makes the SDK raise
    # APIError mid-stream; a transient code still retries.
    events = response_events([text_item("x")])[:1] + [
        {"type": "error", "error": {"type": "server_error", "code": "server_error",
                                    "message": "upstream"}}]
    api = FakeAPI(ok(events), ok(response_events([text_item("DONE")])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert len(api.bodies) == 2


async def test_stream_without_terminal_event_retries(no_sleep):
    truncated = response_events([text_item("partial")])[:-1]
    api = FakeAPI(ok(truncated), ok(response_events([text_item("DONE")])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"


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
    started = response_events([text_item("partial")])[:3]
    api = FakeAPI(broken_stream(started, exc), ok(response_events([text_item("DONE")])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert len(api.bodies) == 2


async def test_mid_stream_transport_errors_exhaust_into_provider_error(no_sleep):
    started = response_events([text_item("partial")])[:3]
    api = FakeAPI(*[broken_stream(started, httpx2.ReadError("reset"))
                    for _ in range(MAX_ATTEMPTS)])
    # The SDK wraps a mid-stream transport failure as APIConnectionError; the
    # message still names the underlying error.
    with pytest.raises(ProviderError, match="ReadError"):
        await provider(api).chat([{"role": "user", "content": "hi"}], [])


async def test_connection_error_retries(no_sleep):
    api = FakeAPI(httpx2.ConnectError("refused"), ok(response_events([text_item("DONE")])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"


async def test_cancellation_is_recorded_and_propagates(tmp_path):
    entered = asyncio.Event()

    async def hang(request):
        entered.set()
        await asyncio.sleep(60)

    p = OpenAIResponsesProvider(model="openai/gpt-5.6-luna", api_key=KEY,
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


# --- wire records, redaction, environment -----------------------------------

async def test_wire_record_redacts_key_and_extracts_screenshots(tmp_path):
    echo = f"Authorization: Bearer {KEY}"
    api = FakeAPI(ok(response_events([text_item(echo)]),
                     headers={"x-request-id": "req_1", "set-cookie": "secret-cookie"}))
    p = provider(api, reasoning={"effort": "high"})
    messages = [{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,aGk="}}]}]
    transcript = TranscriptWriter(tmp_path / "t.jsonl", media_dir=tmp_path / "screenshots")
    await recorded_chat(p, messages, TOOLS, transcript, 1)
    transcript.close()
    raw = (tmp_path / "t.jsonl").read_text("utf-8")
    assert KEY not in raw
    event = json.loads(raw)
    assert event["provider_type"].endswith("OpenAIResponsesProvider")
    (record,) = event["provider_attempts"]
    assert record["provider"] == "openai"
    assert record["request"]["url"] == "https://api.openai.com/v1/responses"
    assert record["request"]["headers"]["authorization"] == "[REDACTED]"
    assert record["response"]["headers"]["set-cookie"] == "[REDACTED]"
    assert record["response"]["headers"]["x-request-id"] == "req_1"
    assert record["response"]["body_kind"] == "assembled_response"
    wire = json.loads(record["request"]["body"])
    image = wire["input"][0]["content"][0]
    # The base64 screenshot is swapped for a sidecar marker in the wire body.
    assert image["image_url"].startswith("bb-image:screenshots/")
    assert wire["reasoning"] == {"effort": "high"}
    response = json.loads(record["response"]["body"])
    assert response["output"][0]["content"][0]["text"] == "Authorization: Bearer [REDACTED]"
    assert event["response"]["provider_content"][0]["type"] == "message"


async def test_error_record_redacts_key_in_error_message(no_sleep, tmp_path):
    api = FakeAPI(api_error(401, "invalid_api_key", message=f"Incorrect API key {KEY}"))
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    with pytest.raises(ProviderError) as info:
        await recorded_chat(provider(api), [{"role": "user", "content": "hi"}], [],
                            transcript, 1)
    transcript.close()
    assert KEY not in str(info.value)
    assert KEY not in (tmp_path / "t.jsonl").read_text("utf-8")


async def test_environment_never_changes_the_request(monkeypatch):
    monkeypatch.setenv("OPENAI_BASE_URL", "https://evil.example/v1")
    monkeypatch.setenv("OPENAI_ORG_ID", "org-stray")
    monkeypatch.setenv("OPENAI_PROJECT_ID", "proj-stray")
    monkeypatch.setenv("OPENAI_CUSTOM_HEADERS",
                       "Authorization: Bearer stray-token\nX-Surprise: 1")
    api = FakeAPI(ok(response_events([text_item("DONE")])))
    await provider(api).chat([{"role": "user", "content": "hi"}], [])
    request = api.requests[0]
    assert str(request.url) == "https://api.openai.com/v1/responses"
    assert request.headers["authorization"] == f"Bearer {KEY}"
    for absent in ("openai-organization", "openai-project", "x-surprise"):
        assert absent not in request.headers



# --- review minors: missing usage (M1), 408/409 retry (M4) ------------------

async def test_completed_call_without_usage_is_cost_unknown_not_free():
    events = response_events([text_item("DONE")])
    events[-1]["response"]["usage"] = None
    turn = await provider(FakeAPI(ok(events))).chat(
        [{"role": "user", "content": "hi"}], [])
    assert turn.cost_usd is None and turn.tokens_in is None
    assert turn.cost_unknown is True


async def test_usage_present_is_not_flagged_unknown():
    turn = await provider(FakeAPI(ok(response_events([text_item("DONE")])))).chat(
        [{"role": "user", "content": "hi"}], [])
    assert turn.cost_unknown is False and turn.cost_usd is not None


async def test_run_total_becomes_unknown_after_a_usage_less_turn(tmp_path):
    first = response_events([call_item("call_1")])
    second = response_events([text_item("DONE")])
    second[-1]["response"]["usage"] = None
    api = FakeAPI(ok(first), ok(second))
    result = await RawRunner(provider(api), vision=False).run(
        "p", FakeMCP(), Budget(tool_calls=5, wall_clock_s=60),
        TranscriptWriter(tmp_path / "t.jsonl"))
    assert result.turns == 2
    # Turn 1 was priced, turn 2 billed with no usage: the total is unknown.
    assert result.cost_usd is None
    record = [json.loads(line) for line in (tmp_path / "t.jsonl").read_text("utf-8").splitlines()
              if '"llm_call"' in line][-1]
    assert record["response"]["cost_unknown"] is True


@pytest.mark.parametrize("status", [408, 409])
async def test_timeout_and_conflict_statuses_retry(no_sleep, status):
    api = FakeAPI(api_error(status, None, kind="server_error", headers={"retry-after": "2"}),
                  ok(response_events([text_item("DONE")])))
    turn = await provider(api).chat([{"role": "user", "content": "hi"}], [])
    assert turn.text == "DONE"
    assert no_sleep == [2.0]


# --- transport-failed attempts are billed (spend-cap ledger work) -----------------

async def test_stream_that_ends_without_a_terminal_event_is_priced_from_the_previous_prompt(no_sleep, tmp_path):
    from blenderbench.providers.pricing import openai_cost_usd
    prior = {**USAGE, "input_tokens": 4000, "input_tokens_details": {"cached_tokens": 3000, "cache_write_tokens": 0},
             "output_tokens": 300}
    truncated = response_events([text_item("partial")])[:-1]
    api = FakeAPI(ok(response_events([text_item("ok")], usage=prior)), ok(truncated),
                  ok(response_events([text_item("DONE")])))
    p = provider(api)
    await p.chat([{"role": "user", "content": "hi"}], [])
    transcript = TranscriptWriter(tmp_path / "t.jsonl")
    turn = await recorded_chat(p, [{"role": "user", "content": "again"}], [], transcript, 2)
    transcript.close()
    estimate = openai_cost_usd("gpt-5.6-luna", {**prior, "output_tokens": 0}, "default")
    assert estimate and estimate > 0
    failed = json.loads((tmp_path / "t.jsonl").read_text("utf-8").splitlines()[-1])["provider_attempts"][0]
    assert failed["failed_attempt_cost_basis"] == "previous_prompt_estimate"
    assert failed["failed_attempt_cost_usd"] == pytest.approx(estimate)
    assert turn.failed_attempts_cost_usd == pytest.approx(estimate)
    assert turn.cost_usd == pytest.approx(openai_cost_usd("gpt-5.6-luna", USAGE, "default") + estimate)


async def test_openai_connection_that_never_opened_costs_nothing(no_sleep):
    api = FakeAPI(ok(response_events([text_item("ok")])), httpx2.ConnectError("refused"),
                  ok(response_events([text_item("DONE")])))
    p = provider(api)
    await p.chat([{"role": "user", "content": "hi"}], [])
    turn = await p.chat([{"role": "user", "content": "again"}], [])
    assert turn.failed_attempts_cost_usd is None
