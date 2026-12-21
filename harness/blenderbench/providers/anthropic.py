# User intent: run `anthropic/*` contestants against the Anthropic Messages API
# directly (not via OpenRouter), behaving like OpenRouterProvider for the runners:
# same streaming/progress, retries, wire records, redaction, and error type.
"""Anthropic Messages API provider.

The runners keep an OpenAI-shaped message list. This module translates it to
Anthropic content blocks on every call and translates the response back into a
provider-neutral ``ModelTurn``.

Thinking round-trip: Anthropic requires thinking blocks (and their signatures)
to be replayed unchanged on later turns, and history to stay append-only. The
OpenAI shape cannot hold them, so each turn's native assistant content is
returned as ``ModelTurn.provider_content``; the runner stores it on the
assistant message it appends (key ``provider_content``) and this provider
replays that list verbatim instead of rebuilding the turn from text/tool_calls.
"""

import copy
import json
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone

import anthropic
import httpx2

from .base import ModelTurn, ProviderError, ToolCall
from .pricing import ANTHROPIC_PRICES_USD_PER_MTOK, anthropic_cost_usd
from .sdk_base import SdkProvider

# Pinned so a stray ANTHROPIC_BASE_URL can never silently redirect a
# benchmark contestant to a different endpoint.
BASE_URL = "https://api.anthropic.com"
MESSAGES_URL = f"{BASE_URL}/v1/messages"

_EPHEMERAL = {"type": "ephemeral"}

# Effort ladder the Anthropic API accepts, leanest -> richest. The contestant
# vocabulary adds "minimal", which the API lacks; it is sent as "low" (the same
# substitution OpenRouter documents for Anthropic effort).
_LADDER = ("low", "medium", "high", "xhigh", "max")
_FULL = _LADDER
_NO_XHIGH = ("low", "medium", "high", "max")

# Budget models (manual extended thinking) get OpenRouter's documented
# effort -> budget_tokens rule, so a contestant thinks as much here as it did
# through OpenRouter: budget = clamp(max_tokens * ratio, 1024, 128000).
# Source: https://openrouter.ai/docs/use-cases/reasoning-tokens
_BUDGET_RATIOS = {"max": 0.95, "xhigh": 0.95, "high": 0.8, "medium": 0.5,
                  "low": 0.2, "minimal": 0.1}
_BUDGET_MIN, _BUDGET_MAX = 1024, 128_000


@dataclass(frozen=True)
class ModelProfile:
    # "adaptive": thinking {type: adaptive} + output_config.effort.
    # "budget":   thinking {type: enabled, budget_tokens: N}, no effort param.
    thinking: str
    efforts: tuple[str, ...]
    max_tokens: int
    # The API thinks when `thinking` is omitted (else omission = no thinking).
    adaptive_by_default: bool
    # Accepts thinking.display; "summarized" is requested so transcripts show
    # reasoning (OpenRouter's default too). Visibility only — not billed.
    display: bool


# Sources: claude-api skill shared/models.md + shared/model-migration.md
# (2026-10). max_tokens is each model's documented output ceiling, since
# OpenRouter requests carried no max_tokens of their own.
_PROFILES: dict[str, ModelProfile] = {
    "claude-fable-5-2":  ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-fable-5-1":  ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-fable-5":    ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-opus-5-6":   ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-opus-5-5":   ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-opus-5":     ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-opus-4-8":   ModelProfile("adaptive", _FULL, 128_000, False, True),
    "claude-opus-4-7":   ModelProfile("adaptive", _FULL, 128_000, False, True),
    "claude-opus-4-6":   ModelProfile("adaptive", _NO_XHIGH, 128_000, False, False),
    "claude-sonnet-5-6": ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-sonnet-5-5": ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-sonnet-5":   ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-sonnet-4-6": ModelProfile("adaptive", _NO_XHIGH, 128_000, False, False),
    # Haiku 5.5: adaptive only, on by default, effort low..max, thinking text
    # omitted unless display "summarized". Two rate cards by prompt length
    # (see pricing.LONG_PROMPT_PRICES_USD_PER_MTOK).
    "claude-haiku-5-5":  ModelProfile("adaptive", _FULL, 128_000, True, True),
    "claude-haiku-4-5":  ModelProfile("budget", (), 64_000, False, False),
}
# A model the table doesn't know gets the current request surface (adaptive +
# effort) with nothing optional; if the API rejects that, the 400 is fatal and
# visible in the transcript rather than guessed around.
_DEFAULT_PROFILE = ModelProfile("adaptive", _FULL, 64_000, False, False)

_FINISH_REASONS = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "max_tokens": "length",
    "model_context_window_exceeded": "length",
    "tool_use": "tool_calls",
    "refusal": "refusal",
}
# Stops that cut generation off mid-output: a trailing tool_use may be partial.
_TRUNCATING_STOPS = ("max_tokens", "model_context_window_exceeded")

_RETRYABLE_ERROR_TYPES = ("overloaded_error", "rate_limit_error", "api_error")

_DATA_URL_RE = re.compile(r"^data:(image/[A-Za-z0-9.+-]+);base64,(.*)$", re.DOTALL)


def api_model_id(model: str) -> str:
    """OpenRouter-style ``anthropic/claude-opus-4.8`` -> API ``claude-opus-4-8``.

    No date suffix is ever appended: the aliases are the documented IDs.
    """
    return model.removeprefix("anthropic/").replace(".", "-")


def known_api_model_ids() -> frozenset[str]:
    """Models the direct Anthropic route serves: profiled or priced here.
    routing.provider_route sends any other ``anthropic/*`` id (including
    OpenRouter ``:beta``-style variants) to OpenRouter."""
    return frozenset(_PROFILES) | frozenset(ANTHROPIC_PRICES_USD_PER_MTOK)


def model_profile(api_id: str) -> ModelProfile:
    return _PROFILES.get(api_id, _DEFAULT_PROFILE)


def _effective_effort(effort: str, supported: tuple[str, ...]) -> str:
    """Map a contestant effort onto the model's ladder, never stepping up."""
    level = "low" if effort == "minimal" else effort
    if level in supported:
        return level
    if level not in _LADDER:
        raise ValueError(f"unknown reasoning effort {effort!r}")
    for candidate in reversed(_LADDER[:_LADDER.index(level)]):
        if candidate in supported:
            return candidate
    raise ValueError(f"no supported effort at or below {effort!r}")


def thinking_params(api_id: str, reasoning: dict | None) -> dict:
    """The thinking/effort request fields for a contestant's ``reasoning``.

    No reasoning -> what OpenRouter sent upstream, which is nothing: the model
    runs its API default (adaptive thinking on models where that is the
    default, none otherwise). Sampling params and tool_choice are never sent.
    """
    profile = model_profile(api_id)
    effort = None
    if reasoning:
        if not isinstance(reasoning, dict) or set(reasoning) != {"effort"}:
            raise ValueError(
                f"{api_id}: only reasoning {{effort: <level>}} maps to the "
                f"Anthropic API, got {reasoning!r}")
        effort = reasoning["effort"]

    if profile.thinking == "budget":
        if effort is None:
            return {}
        if effort not in _BUDGET_RATIOS:
            raise ValueError(f"unknown reasoning effort {effort!r}")
        budget = int(profile.max_tokens * _BUDGET_RATIOS[effort])
        budget = max(min(budget, _BUDGET_MAX), _BUDGET_MIN)
        return {"thinking": {"type": "enabled", "budget_tokens": budget}}

    thinking: dict = {"type": "adaptive"}
    if profile.display:
        thinking["display"] = "summarized"
    if effort is None:
        # Spelling out adaptive is equivalent to omission only where adaptive
        # is the default; elsewhere omission means "don't think".
        return {"thinking": thinking} if profile.adaptive_by_default else {}
    return {"thinking": thinking,
            "output_config": {"effort": _effective_effort(effort, profile.efforts)}}


# --- OpenAI-shaped history -> Anthropic blocks ------------------------------

def _image_block(url: str) -> dict:
    match = _DATA_URL_RE.match(url)
    if match:
        # media_type precedes data: the transcript's screenshot extractor
        # relies on that order to find base64 images inside wire bodies.
        return {"type": "image", "source": {"type": "base64",
                                            "media_type": match.group(1),
                                            "data": match.group(2)}}
    return {"type": "image", "source": {"type": "url", "url": url}}


def _content_blocks(content) -> list[dict]:
    """User/system content (str or OpenAI parts) as Anthropic blocks."""
    if content is None:
        return []
    if isinstance(content, str):
        return [{"type": "text", "text": content}] if content else []
    blocks = []
    for part in content:
        kind = part.get("type")
        if kind == "text" and part.get("text"):
            blocks.append({"type": "text", "text": part["text"]})
        elif kind == "image_url":
            image = part.get("image_url") or {}
            url = image.get("url") if isinstance(image, dict) else image
            if url:
                blocks.append(_image_block(url))
        else:
            raise ProviderError(f"unsupported message content part: {kind!r}")
    return blocks


def _assistant_blocks(msg: dict) -> list[dict]:
    native = msg.get("provider_content")
    if native is not None:
        # Verbatim replay: thinking blocks must not be edited or dropped.
        return copy.deepcopy(native)
    blocks = _content_blocks(msg.get("content"))
    for tc in msg.get("tool_calls") or []:
        fn = tc.get("function") or {}
        try:
            arguments = json.loads(fn.get("arguments") or "{}")
        except json.JSONDecodeError:
            arguments = {}
        blocks.append({"type": "tool_use", "id": tc["id"], "name": fn.get("name"),
                       "input": arguments if isinstance(arguments, dict) else {}})
    return blocks


def _is_image_only(blocks: list[dict]) -> bool:
    return bool(blocks) and all(b["type"] == "image" for b in blocks)


def to_anthropic(messages: list[dict]) -> tuple[list[dict], list[dict]]:
    """Translate OpenAI-shaped ``messages`` to (system blocks, messages).

    - system messages -> top-level system text blocks
    - tool messages -> tool_result blocks in a user turn
    - an image-only user message right after a tool result (the runners'
      screenshot) is folded INTO that tool_result: the API wants tool_result
      blocks first in a user turn, and the image is the tool's output
    - consecutive same-role turns merge; tool_results stay ahead of other blocks
    """
    system: list[dict] = []
    out: list[dict] = []

    def append(role: str, blocks: list[dict]) -> None:
        if not blocks:
            return
        if out and out[-1]["role"] == role:
            merged = out[-1]["content"] + blocks
            if role == "user":
                merged = ([b for b in merged if b["type"] == "tool_result"]
                          + [b for b in merged if b["type"] != "tool_result"])
            out[-1]["content"] = merged
        else:
            out.append({"role": role, "content": list(blocks)})

    for msg in messages:
        role = msg.get("role")
        if role == "system":
            system.extend(_content_blocks(msg.get("content")))
        elif role == "assistant":
            append("assistant", _assistant_blocks(msg))
        elif role == "tool":
            result: dict = {"type": "tool_result", "tool_use_id": msg["tool_call_id"]}
            text = _content_blocks(msg.get("content"))
            if text:
                result["content"] = text
            append("user", [result])
        elif role == "user":
            blocks = _content_blocks(msg.get("content"))
            prev = out[-1]["content"][-1] if out and out[-1]["role"] == "user" else None
            if prev is not None and prev["type"] == "tool_result" and _is_image_only(blocks):
                prev["content"] = prev.get("content", []) + blocks
            else:
                append("user", blocks)
        else:
            raise ProviderError(f"unsupported message role: {role!r}")
    return system, out


def to_anthropic_tools(tools: list[dict]) -> list[dict]:
    out = []
    for tool in tools:
        fn = tool.get("function") or tool
        entry = {"name": fn["name"],
                 "input_schema": fn.get("parameters") or {"type": "object",
                                                          "properties": {}}}
        if fn.get("description"):
            entry["description"] = fn["description"]
        out.append(entry)
    return out


def _with_cache_breakpoints(system: list[dict], messages: list[dict]) -> None:
    """Two explicit ephemeral (5-minute) breakpoints, mirroring OpenRouter's:

    - last system block: tools render before system, so this caches the
      stable tools + system prefix for the whole run
    - last block of the last message: advances each turn, so a tool loop
      re-reads the prior conversation from cache instead of paying for it
    Mutates the (already copied) structures in place.
    """
    if system:
        system[-1]["cache_control"] = dict(_EPHEMERAL)
    if messages and messages[-1]["content"]:
        last = messages[-1]["content"][-1]
        if last.get("type") not in ("thinking", "redacted_thinking"):
            last["cache_control"] = dict(_EPHEMERAL)


# --- the provider ------------------------------------------------------------

class AnthropicProvider(SdkProvider):
    route = "anthropic"
    vendor_label = "Anthropic"
    request_url = MESSAGES_URL

    def __init__(self, model: str, api_key: str, **kwargs):
        super().__init__(model, api_key, **kwargs)
        self.api_model = api_model_id(model)
        self._profile = model_profile(self.api_model)
        # Validated at construction so a bad reasoning config fails the run
        # before any Blender work, not on the first model call.
        self._thinking = thinking_params(self.api_model, self._reasoning)

    # --- request construction ---

    def build_params(self, messages: list[dict], tools: list[dict]) -> dict:
        """The exact Messages API request for this call (minus `stream`)."""
        system, converted = to_anthropic(messages)
        _with_cache_breakpoints(system, converted)
        params: dict = {"model": self.api_model,
                        "max_tokens": self._profile.max_tokens,
                        "messages": converted}
        if system:
            params["system"] = system
        if tools:
            params["tools"] = to_anthropic_tools(tools)
        params.update(copy.deepcopy(self._thinking))
        return params

    # --- one wire attempt ---

    async def _attempt(self, params: dict, attempt: int, call_started_at: str,
                       emit_last: list) -> tuple:
        """One wire attempt -> ("ok", turn) | ("retry", err, wait) | ("fatal", err).
        Always records exactly one provider attempt."""
        started_at = datetime.now(timezone.utc).isoformat()
        started_monotonic = time.monotonic()
        seen: dict = {}

        async def on_request(request):
            seen["request"] = request

        async def on_response(response):
            seen["response"] = response

        http_client = anthropic.DefaultAsyncHttpxClient(
            transport=self._transport,
            event_hooks={"request": [on_request], "response": [on_response]})
        client = anthropic.AsyncAnthropic(
            api_key=self._api_key, base_url=BASE_URL, max_retries=0,
            timeout=anthropic.Timeout(self._timeout_s), http_client=http_client)
        # The SDK merges ANTHROPIC_CUSTOM_HEADERS from the environment into
        # every request (even over anthropic-version). A benchmark request must
        # not change with stray env, so drop them; the test pins this.
        client._custom_headers = {}
        # The live stream, so a failed attempt can still report the usage the
        # API had streamed before it broke.
        holder: dict = {}

        def record(response_body: bytes | None = None, status: int | None = None,
                   headers=None, error: BaseException | None = None,
                   transport_failed: bool = False) -> None:
            self._record_attempt(attempt=attempt, started_at=started_at,
                                 started_monotonic=started_monotonic, params=params,
                                 request=seen.get("request"),
                                 response=seen.get("response"),
                                 response_body=response_body, status=status,
                                 headers=headers, error=error,
                                 partial_usage=(self._snapshot_usage(holder)
                                                if error is not None else None),
                                 transport_failed=transport_failed)

        try:
            if self._stream:
                message = await self._stream_message(client, params, call_started_at,
                                                     emit_last, holder)
            else:
                message = await client.messages.create(**params)
        except anthropic.APIStatusError as exc:
            body = exc.body if exc.body is not None else {"message": exc.message}
            record(response_body=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                   status=exc.status_code, headers=exc.response.headers, error=exc)
            return self._classify_status_error(exc)
        except anthropic.APIConnectionError as exc:
            # Includes APITimeoutError: a per-read idle timeout, like OpenRouter's.
            record(error=exc, transport_failed=True)
            return ("retry", ProviderError(f"connection error: {exc}"), None)
        except httpx2.HTTPError as exc:
            # A transport failure while iterating the SSE body (read timeout,
            # dropped connection, protocol error) is raised raw by the SDK, not
            # as APIConnectionError. Retry it like any other transport error so
            # the runner sees ProviderError and the scene is salvaged.
            record(error=exc, transport_failed=True)
            return ("retry", ProviderError(
                f"stream interrupted: {type(exc).__name__}: {self._redact_text(str(exc))}"),
                None)
        except anthropic.AnthropicError as exc:
            record(error=exc)
            return ("fatal", ProviderError(f"Anthropic client error: {exc}"))
        except BaseException as exc:
            record(error=exc)
            raise
        finally:
            await client.close()

        record(response_body=message.to_json(indent=None).encode("utf-8"),
               status=getattr(seen.get("response"), "status_code", 200))
        return ("ok", self._parse(message))

    @staticmethod
    def _snapshot_usage(holder: dict) -> dict | None:
        """Usage the stream had reported before it failed (message_start's
        input/cache counts, last message_delta's output), else None."""
        stream = holder.get("stream")
        if stream is None:
            return None
        try:
            snapshot = stream.current_message_snapshot
        except AssertionError:  # no message_start yet
            return None
        return snapshot.usage.to_dict() if snapshot.usage is not None else None

    def _lower_bound_cost(self, partial_usage: dict) -> float | None:
        # Output is counted only up to the last message_delta.
        return anthropic_cost_usd(self.api_model, partial_usage)

    def _input_only_usage(self, usage: dict) -> dict | None:
        return {**usage, "output_tokens": 0}

    async def _stream_message(self, client, params: dict, call_started_at: str,
                              emit_last: list, holder: dict):
        chunks = 0
        est_chars = 0
        tokens_out = None
        async with client.messages.stream(**params) as stream:
            holder["stream"] = stream
            async for event in stream:
                chunks += 1
                if event.type == "content_block_delta":
                    delta = event.delta
                    if delta.type == "text_delta":
                        est_chars += len(delta.text)
                    elif delta.type == "thinking_delta":
                        est_chars += len(delta.thinking)
                    elif delta.type == "input_json_delta":
                        est_chars += len(delta.partial_json)
                elif event.type == "message_delta" and event.usage is not None:
                    tokens_out = event.usage.output_tokens
                self._emit_progress(call_started_at, emit_last, tokens_out=tokens_out,
                                    tokens_estimate=est_chars // 4, chunks=chunks,
                                    finished=False)
            return await stream.get_final_message()

    def _classify_status_error(self, exc) -> tuple:
        """429, 5xx (incl. 529 overloaded), and mid-stream overloaded/rate/api
        error events retry; every other status is fatal."""
        status = exc.status_code
        error_type = None
        detail = exc.message
        if isinstance(exc.body, dict):
            inner = exc.body.get("error")
            if not isinstance(inner, dict):
                inner = exc.body
            error_type = inner.get("type")
            detail = inner.get("message") or detail
        message = self._redact_text(str(detail))[:500]
        label = f"HTTP {status} {error_type}" if error_type else f"HTTP {status}"
        err = ProviderError(f"{label}: {message}")
        if status == 429 or status >= 500 or error_type in _RETRYABLE_ERROR_TYPES:
            return ("retry", err, self._retry_after_s(exc.response.headers))
        return ("fatal", err)

    # --- response -> ModelTurn ---

    def _parse(self, message) -> ModelTurn:
        content = [block.to_dict() for block in message.content]
        stop_reason = message.stop_reason
        texts = [b["text"] for b in content if b.get("type") == "text" and b.get("text")]
        tool_calls: list[ToolCall] = []
        # Only the final content block can have been cut off by a truncating
        # stop; earlier tool calls in the same turn are complete and stay valid.
        truncated_index = (len(content) - 1
                           if stop_reason in _TRUNCATING_STOPS and content
                           and content[-1].get("type") == "tool_use" else None)
        # A refusal can cut a tool_use off mid-input: nothing from it may run.
        if stop_reason != "refusal":
            for index, block in enumerate(content):
                if block.get("type") != "tool_use":
                    continue
                arguments = block.get("input")
                raw = json.dumps(arguments, ensure_ascii=False)
                if index == truncated_index:
                    # The SDK hands back a truncated input as a valid-looking
                    # partial object; route it through the malformed-call path.
                    tool_calls.append(ToolCall(
                        id=block["id"], name=block["name"], arguments=None,
                        raw_arguments=raw,
                        parse_error=f"tool input truncated (stop_reason={stop_reason})"))
                elif not isinstance(arguments, dict):
                    tool_calls.append(ToolCall(
                        id=block["id"], name=block["name"], arguments=None,
                        raw_arguments=raw, parse_error="tool input is not an object"))
                else:
                    tool_calls.append(ToolCall(id=block["id"], name=block["name"],
                                               arguments=arguments, raw_arguments=raw))

        usage = message.usage.to_dict() if message.usage is not None else None
        self._remember_usage(usage)
        tokens_in = cached = tokens_out = None
        if usage is not None:
            cached = usage.get("cache_read_input_tokens") or 0
            written = usage.get("cache_creation_input_tokens") or 0
            # Same meaning as OpenRouter's prompt_tokens: the WHOLE prompt.
            # Anthropic's input_tokens is only the uncached remainder.
            if usage.get("input_tokens") is not None:
                tokens_in = usage["input_tokens"] + cached + written
            tokens_out = usage.get("output_tokens")
        return ModelTurn(
            text="".join(texts) if texts else None,
            tool_calls=tool_calls,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            cost_usd=anthropic_cost_usd(self.api_model, usage),
            # A completed call with no usage was still billed: unknown, not free.
            cost_unknown=usage is None,
            cached_tokens=cached,
            finish_reason=_FINISH_REASONS.get(stop_reason, stop_reason),
            provider_content=content,
        )
