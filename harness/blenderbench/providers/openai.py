# User intent: run `openai/*` contestants against the OpenAI Responses API
# directly on the user's own OpenAI key (not via OpenRouter), behaving like the
# OpenRouter and Anthropic providers for the runners: same streaming/progress,
# retries, wire records, redaction, refusal handling and error type.
"""OpenAI Responses API provider (stateless).

The runners keep an OpenAI-chat-shaped message list. This module translates it
to Responses input items on every call and translates the response back into a
provider-neutral ``ModelTurn``.

Stateless reasoning round-trip: requests go out with ``store=false`` and
``include=["reasoning.encrypted_content"]``, so nothing is kept server-side and
each reasoning item comes back with its encrypted chain of thought. Every
output item of a turn (reasoning, assistant message with its ``phase``,
function calls) is returned as ``ModelTurn.provider_content``; the runner
stores it on the assistant message it appends, and this provider replays that
list verbatim on the next call -- the documented ``input += response.output``
pattern -- so a reasoning model keeps its chain across tool calls.
"""

import copy
import json
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx2
import openai

from .base import ModelTurn, ProviderError, ToolCall
from .pricing import OPENAI_PRICES_USD_PER_MTOK, openai_cost_usd
from .sdk_base import SdkProvider, effective_effort  # noqa: F401 (re-export)

# Pinned so a stray OPENAI_BASE_URL can never silently redirect a benchmark
# contestant (or move it onto a regional endpoint that bills differently).
BASE_URL = "https://api.openai.com/v1"
RESPONSES_URL = f"{BASE_URL}/responses"

_NONE_TO_MAX = ("none", "low", "medium", "high", "xhigh", "max")
_LOW_TO_MAX = ("low", "medium", "high", "xhigh", "max")


@dataclass(frozen=True)
class ModelProfile:
    # A reasoning model: send `include` for encrypted reasoning and accept
    # `reasoning.effort`. Non-reasoning models reject both.
    reasoning: bool
    # Efforts the model accepts; None = not documented here, sent unchanged
    # (an unsupported value is then a visible, fatal 400).
    efforts: tuple[str, ...] | None


# Source: each model's page, https://developers.openai.com/api/docs/models/<id>
# ("reasoning.effort supports ..."), fetched 2026-11-12.
_PROFILES: dict[str, ModelProfile] = {
    # https://developers.openai.com/api/docs/models/gpt-6.3-astra
    "gpt-6.3-astra": ModelProfile(True, _LOW_TO_MAX),
    # GPT-6.2 (fetched 2026-11-17): the model pages and reasoning guide state
    # only that both "reject requests that set reasoning.effort ... to none";
    # no supported list is published, so efforts pass through unchanged and an
    # unsupported level is a visible 400.
    "gpt-6.2-astra": ModelProfile(True, None),
    "gpt-6.2-sol":   ModelProfile(True, None),
    "gpt-6-astra":   ModelProfile(True, _LOW_TO_MAX),
    "gpt-6-sol":     ModelProfile(True, _NONE_TO_MAX),
    "gpt-6-luna":    ModelProfile(True, _NONE_TO_MAX),
    # Reasoning guide: "GPT-6.1 Sol does not support none or minimal".
    "gpt-6.1-sol":   ModelProfile(True, _LOW_TO_MAX),
    "gpt-5.6-sol":   ModelProfile(True, _NONE_TO_MAX),
    "gpt-5.6-terra": ModelProfile(True, _NONE_TO_MAX),
    "gpt-5.6-luna":  ModelProfile(True, _NONE_TO_MAX),
}
# Pre-reasoning families: no `reasoning`, no encrypted-content include.
_NON_REASONING_RE = re.compile(r"^(gpt-4|gpt-3\.5|chatgpt-4o)|-chat(-latest)?$|^chat-latest$")
_DEFAULT_PROFILE = ModelProfile(True, None)


# incomplete_details.reason values that are a safety stop, not truncation.
_SAFETY_STOPS = ("content_filter", "steered")

# Incomplete/failed codes that are worth another attempt.
_RETRYABLE_CODES = {"server_error", "rate_limit_exceeded", "server_is_overloaded",
                    "slow_down", "internal_error", "service_unavailable"}
# 429s that are billing state, not throttling: retrying cannot help.
_BILLING_CODES = {"insufficient_quota", "credit_balance_exhausted",
                  "organization_spend_limit_exceeded", "project_spend_limit_exceeded",
                  "organization_usage_limit_exceeded"}


def api_model_id(model: str) -> str:
    """OpenRouter-style ``openai/gpt-5.6-luna`` -> API ``gpt-5.6-luna``.

    The single place OpenRouter and OpenAI model ids are reconciled. Every
    model the direct route serves (``known_api_model_ids``) has the same id
    on both, so this only drops the prefix; ids that differ or exist only on
    OpenRouter are not known and stay on the OpenRouter route.
    """
    return model.removeprefix("openai/")


def known_api_model_ids() -> frozenset[str]:
    """Models the direct OpenAI route serves: profiled or priced here.
    routing.provider_route sends any other ``openai/*`` id to OpenRouter."""
    return frozenset(_PROFILES) | frozenset(OPENAI_PRICES_USD_PER_MTOK)


def model_profile(api_id: str) -> ModelProfile:
    profile = _PROFILES.get(api_id)
    if profile is not None:
        return profile
    if _NON_REASONING_RE.search(api_id):
        return ModelProfile(False, ())
    return _DEFAULT_PROFILE


def reasoning_params(api_id: str, reasoning: dict | None) -> dict:
    """The reasoning request fields for a contestant's ``reasoning``.

    No reasoning -> nothing, which is what OpenRouter sent upstream: the model
    runs its API default effort. Reasoning summaries are not requested (some
    organizations must be verified first, which would fail every call).
    """
    profile = model_profile(api_id)
    params: dict = {}
    if profile.reasoning:
        params["include"] = ["reasoning.encrypted_content"]
    if reasoning:
        if not isinstance(reasoning, dict) or set(reasoning) != {"effort"}:
            raise ValueError(
                f"{api_id}: only reasoning {{effort: <level>}} maps to the "
                f"OpenAI API, got {reasoning!r}")
        if not profile.reasoning:
            raise ValueError(f"{api_id} is not a reasoning model")
        params["reasoning"] = {
            "effort": effective_effort(reasoning["effort"], profile.efforts)}
    return params


# --- OpenAI-chat history -> Responses input items ---------------------------

def _input_parts(content) -> list[dict]:
    """User/system/tool content (str or chat parts) as Responses input parts."""
    if content is None:
        return []
    if isinstance(content, str):
        return [{"type": "input_text", "text": content}] if content else []
    parts = []
    for part in content:
        kind = part.get("type")
        if kind == "text":
            if part.get("text"):
                parts.append({"type": "input_text", "text": part["text"]})
        elif kind == "image_url":
            image = part.get("image_url") or {}
            url = image.get("url") if isinstance(image, dict) else image
            detail = image.get("detail") if isinstance(image, dict) else None
            if url:
                # A data URL passes through unchanged, so the transcript's
                # screenshot extractor finds it in the wire body as-is.
                parts.append({"type": "input_image", "image_url": url,
                              "detail": detail or "auto"})
        else:
            raise ProviderError(f"unsupported message content part: {kind!r}")
    return parts


def _text_only(content) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    return "".join(p.get("text") or "" for p in content if p.get("type") == "text")


def to_responses_input(messages: list[dict]) -> list[dict]:
    """Translate OpenAI-chat ``messages`` to Responses ``input`` items.

    - system/user -> message items with input_text / input_image parts
    - assistant -> its recorded ``provider_content`` (the turn's own output
      items: reasoning, message with phase, function calls) verbatim when
      present, else an assistant message plus function_call items
    - tool -> function_call_output (text; a part list keeps its images)
    The image-only user message the runners add after a tool result stays a
    separate user message, as it was on the OpenRouter route.
    """
    items: list[dict] = []
    for msg in messages:
        role = msg.get("role")
        if role in ("system", "user"):
            parts = _input_parts(msg.get("content"))
            if parts:
                items.append({"role": role, "content": parts})
        elif role == "assistant":
            native = msg.get("provider_content")
            if native is not None:
                items.extend(copy.deepcopy(native))
                continue
            text = _text_only(msg.get("content"))
            if text:
                items.append({"role": "assistant", "content": text})
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                items.append({"type": "function_call", "call_id": tc["id"],
                              "name": fn.get("name"),
                              "arguments": fn.get("arguments") or "{}"})
        elif role == "tool":
            content = msg.get("content")
            output = (content or "") if isinstance(content, str) or content is None \
                else _input_parts(content)
            items.append({"type": "function_call_output",
                          "call_id": msg["tool_call_id"], "output": output})
        else:
            raise ProviderError(f"unsupported message role: {role!r}")
    return items


def to_responses_tools(tools: list[dict]) -> list[dict]:
    """Chat-completions function tools -> flat Responses function tools.

    ``strict`` is pinned off: the Responses API would otherwise enforce strict
    schemas, which MCP tool schemas don't meet, and OpenRouter never asked for
    strict validation either.
    """
    out = []
    for tool in tools:
        fn = tool.get("function") or tool
        entry = {"type": "function", "name": fn["name"],
                 "parameters": fn.get("parameters") or {"type": "object",
                                                        "properties": {}},
                 "strict": False}
        if fn.get("description"):
            entry["description"] = fn["description"]
        out.append(entry)
    return out


# --- the provider ------------------------------------------------------------

class OpenAIResponsesProvider(SdkProvider):
    route = "openai"
    vendor_label = "OpenAI"
    request_url = RESPONSES_URL

    def __init__(self, model: str, api_key: str, **kwargs):
        super().__init__(model, api_key, **kwargs)
        self.api_model = api_model_id(model)
        self._profile = model_profile(self.api_model)
        # Validated at construction so a bad reasoning config fails the run
        # before any Blender work, not on the first model call.
        self._reasoning_params = reasoning_params(self.api_model, self._reasoning)

    # --- request construction ---

    def build_params(self, messages: list[dict], tools: list[dict]) -> dict:
        """The exact Responses API request for this call (minus `stream`).

        Sampling params, tool_choice, max_output_tokens and service_tier are
        never sent, matching what OpenRouter forwarded: the model's defaults
        apply and the project's default (standard) tier serves the call.
        """
        params: dict = {"model": self.api_model,
                        "input": to_responses_input(messages),
                        "store": False}
        if tools:
            params["tools"] = to_responses_tools(tools)
        params.update(copy.deepcopy(self._reasoning_params))
        return params

    def _client(self, seen: dict) -> openai.AsyncOpenAI:
        async def on_request(request):
            seen["request"] = request

        async def on_response(response):
            seen["response"] = response

        http_client = openai.DefaultAsyncHttpxClient(
            transport=self._transport,
            event_hooks={"request": [on_request], "response": [on_response]})
        client = openai.AsyncOpenAI(
            api_key=self._api_key, base_url=BASE_URL, max_retries=0,
            timeout=openai.Timeout(self._timeout_s), http_client=http_client)
        # The SDK folds OPENAI_ORG_ID, OPENAI_PROJECT_ID and
        # OPENAI_CUSTOM_HEADERS (which may even carry an Authorization header)
        # from the environment into every request. A benchmark request must
        # depend only on the configured key, so drop them; a test pins this.
        client.organization = None
        client.project = None
        client._custom_headers = {}
        if hasattr(client, "_ambient_authorizations"):
            client._ambient_authorizations = frozenset()
        return client

    # --- one wire attempt ---

    async def _attempt(self, params: dict, attempt: int, call_started_at: str,
                       emit_last: list) -> tuple:
        """One wire attempt -> ("ok", turn) | ("retry", err, wait) | ("fatal", err).
        Always records exactly one provider attempt."""
        started_at = datetime.now(timezone.utc).isoformat()
        started_monotonic = time.monotonic()
        seen: dict = {}
        client = self._client(seen)

        def record(response_body: bytes | None = None, status: int | None = None,
                   headers=None, error: BaseException | None = None,
                   partial_usage: dict | None = None,
                   billed_usage: dict | None = None,
                   transport_failed: bool = False) -> None:
            self._record_attempt(attempt=attempt, started_at=started_at,
                                 started_monotonic=started_monotonic, params=params,
                                 request=seen.get("request"),
                                 response=seen.get("response"),
                                 response_body=response_body, status=status,
                                 headers=headers, error=error,
                                 partial_usage=partial_usage,
                                 billed_usage=billed_usage,
                                 body_kind="assembled_response",
                                 transport_failed=transport_failed)

        def status_code() -> int:
            return getattr(seen.get("response"), "status_code", 200)

        try:
            if self._stream:
                outcome = await self._stream_response(client, params, call_started_at,
                                                      emit_last)
            else:
                outcome = ("response", await client.responses.create(**params))
        except openai.APIStatusError as exc:
            body = exc.body if exc.body is not None else {"message": exc.message}
            record(response_body=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                   status=exc.status_code, headers=exc.response.headers, error=exc)
            return self._classify_status_error(exc)
        except openai.APIConnectionError as exc:
            # Includes APITimeoutError (a per-read idle timeout, like
            # OpenRouter's) and transport failures mid-stream, which this SDK
            # wraps too. Name the underlying cause in the message.
            record(error=exc, transport_failed=True)
            cause = exc.__cause__
            detail = (f"{type(cause).__name__}: {self._redact_text(str(cause))}"
                      if cause is not None else str(exc))
            return ("retry", ProviderError(f"connection error: {detail}"), None)
        except openai.APIError as exc:
            # An SSE event carrying an `error` object, raised by the SDK
            # mid-stream (no HTTP status: the 200 had already started).
            body = exc.body if isinstance(exc.body, dict) else {"message": exc.message}
            record(response_body=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                   status=status_code(), error=exc)
            return self._classify_error_object(body, exc.message)
        except httpx2.HTTPError as exc:
            # A transport failure while iterating the SSE body (read timeout,
            # dropped connection, protocol error) is raised raw by the SDK.
            # Retry it like any other transport error so the runner sees
            # ProviderError and the scene is salvaged.
            record(error=exc, transport_failed=True)
            return ("retry", ProviderError(
                f"stream interrupted: {type(exc).__name__}: {self._redact_text(str(exc))}"),
                None)
        except openai.OpenAIError as exc:
            record(error=exc)
            return ("fatal", ProviderError(f"OpenAI client error: {self._redact_text(str(exc))}"))
        except BaseException as exc:
            record(error=exc)
            raise
        finally:
            await client.close()

        kind, payload = outcome
        if kind == "error_event":
            # A typed `error` stream event (or a stream that ended without a
            # terminal event): nothing usable was produced.
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            err = ProviderError(self._error_label(payload, None))
            # A stream that ended with no terminal event broke in transit after the request was accepted.
            record(response_body=body, status=status_code(), error=err,
                   transport_failed=(payload or {}).get("code") == "stream_incomplete")
            return self._classify_error_object(payload, None)

        response = payload
        response_dict = response.to_dict()
        body = json.dumps(response_dict, ensure_ascii=False).encode("utf-8")
        if response.status == "failed":
            error_obj = response_dict.get("error") or {}
            err = ProviderError(self._error_label(error_obj, "response failed"))
            usage = response_dict.get("usage")
            record(response_body=body, status=status_code(), error=err,
                   billed_usage=usage if isinstance(usage, dict) else {})
            return self._classify_error_object(error_obj, "response failed")
        record(response_body=body, status=status_code())
        return ("ok", self._parse(response_dict))

    def _lower_bound_cost(self, partial_usage: dict) -> float | None:
        return openai_cost_usd(self.api_model, partial_usage)

    def _input_only_usage(self, usage: dict) -> dict | None:
        return {**usage, "output_tokens": 0}

    async def _stream_response(self, client, params: dict, call_started_at: str,
                               emit_last: list) -> tuple:
        """Consume the event stream -> ("response", Response) for a terminal
        completed/incomplete/failed event, else ("error_event", error dict).

        Output items are also collected from ``response.output_item.done`` so
        a terminal event that omits ``output`` still yields the full turn.
        """
        chunks = 0
        est_chars = 0
        done_items: dict[int, object] = {}
        stream = await client.responses.create(**params, stream=True)
        async for event in stream:
            chunks += 1
            kind = event.type
            if kind in ("response.output_text.delta", "response.refusal.delta",
                        "response.function_call_arguments.delta",
                        "response.reasoning_summary_text.delta",
                        "response.reasoning_text.delta"):
                est_chars += len(getattr(event, "delta", "") or "")
            elif kind == "response.output_item.done":
                done_items[event.output_index] = event.item
            elif kind in ("response.completed", "response.incomplete",
                          "response.failed"):
                response = event.response
                if not response.output and done_items:
                    response.output = [done_items[i] for i in sorted(done_items)]
                return ("response", response)
            elif kind == "error":
                return ("error_event", {"code": getattr(event, "code", None),
                                        "message": getattr(event, "message", None),
                                        "param": getattr(event, "param", None)})
            self._emit_progress(call_started_at, emit_last, tokens_out=None,
                                tokens_estimate=est_chars // 4, chunks=chunks,
                                finished=False)
        return ("error_event", {"code": "stream_incomplete",
                                "message": "stream ended without a terminal response event"})

    # --- error classification ---

    def _error_label(self, error_obj: dict | None, fallback: str | None) -> str:
        error_obj = error_obj if isinstance(error_obj, dict) else {}
        code = error_obj.get("code") or error_obj.get("type")
        detail = self._redact_text(str(error_obj.get("message") or fallback or ""))[:500]
        return f"{code}: {detail}" if code else detail

    def _classify_error_object(self, error_obj: dict | None, fallback: str | None) -> tuple:
        """A mid-stream error / failed response: transient codes retry (no
        Retry-After exists on a 200 stream), everything else is fatal."""
        error_obj = error_obj if isinstance(error_obj, dict) else {}
        err = ProviderError(self._error_label(error_obj, fallback))
        code = error_obj.get("code") or error_obj.get("type")
        if code in _RETRYABLE_CODES or code == "stream_incomplete":
            return ("retry", err, None)
        return ("fatal", err)

    def _classify_status_error(self, exc) -> tuple:
        """408 timeouts, 409 conflicts, 429 throttling and 5xx retry (the
        SDK's own default retry set), honoring Retry-After; billing 429s
        (quota, spend or usage limit) and every other status are fatal."""
        status = exc.status_code
        error_obj = exc.body if isinstance(exc.body, dict) else {}
        if isinstance(error_obj.get("error"), dict):
            error_obj = error_obj["error"]
        code = error_obj.get("code")
        kind = error_obj.get("type")
        detail = self._redact_text(str(error_obj.get("message") or exc.message))[:500]
        # Type and code both go in the message: console queue-stop markers
        # match on them (e.g. "insufficient_quota", "spend_limit_exceeded").
        tags = [t for t in dict.fromkeys((kind, code)) if t]
        label = " ".join([f"HTTP {status}", *tags])
        err = ProviderError(f"{label}: {detail}")
        if code in _BILLING_CODES or kind == "insufficient_quota":
            return ("fatal", err)
        if status in (408, 409, 429) or status >= 500:
            return ("retry", err, self._retry_after_s(exc.response.headers))
        return ("fatal", err)

    # --- response -> ModelTurn ---

    def _parse(self, response: dict) -> ModelTurn:
        output = response.get("output") or []
        status = response.get("status")
        incomplete = (response.get("incomplete_details") or {}).get("reason")
        texts: list[str] = []
        refusals: list[str] = []
        calls: list[dict] = []
        for item in output:
            if item.get("type") == "message":
                for part in item.get("content") or []:
                    if part.get("type") == "output_text" and part.get("text"):
                        texts.append(part["text"])
                    elif part.get("type") == "refusal":
                        refusals.append(part.get("refusal") or "")
            elif item.get("type") == "function_call":
                calls.append(item)

        if refusals or (status == "incomplete" and incomplete in _SAFETY_STOPS):
            # A refusal part, or a safety stop cutting the response off, is a
            # decline like the Anthropic route's stop_reason "refusal": the
            # run ends "refused" (never votable) and no tool call runs.
            finish_reason = "refusal"
        elif status == "incomplete":
            finish_reason = {"max_output_tokens": "length"}.get(incomplete,
                                                                incomplete or "length")
        elif calls:
            finish_reason = "tool_calls"
        else:
            finish_reason = "stop"

        tool_calls: list[ToolCall] = []
        # A refusal can cut a call off mid-arguments: nothing from it may run.
        if finish_reason != "refusal":
            truncated_id = (output[-1].get("call_id")
                            if status == "incomplete" and output
                            and output[-1].get("type") == "function_call" else None)
            for item in calls:
                raw = item.get("arguments") or ""
                name, call_id = item.get("name"), item.get("call_id")
                if call_id == truncated_id or item.get("status") == "incomplete":
                    # Only the final item can have been cut off; earlier calls
                    # in the same turn are complete and stay valid.
                    tool_calls.append(ToolCall(
                        id=call_id, name=name, arguments=None, raw_arguments=raw,
                        parse_error=f"tool arguments truncated "
                                    f"(incomplete: {incomplete or 'unknown'})"))
                    continue
                try:
                    arguments = json.loads(raw or "{}")
                except json.JSONDecodeError as exc:
                    tool_calls.append(ToolCall(id=call_id, name=name, arguments=None,
                                               raw_arguments=raw, parse_error=str(exc)))
                    continue
                if not isinstance(arguments, dict):
                    tool_calls.append(ToolCall(
                        id=call_id, name=name, arguments=None, raw_arguments=raw,
                        parse_error="tool arguments are not an object"))
                else:
                    tool_calls.append(ToolCall(id=call_id, name=name,
                                               arguments=arguments, raw_arguments=raw))

        usage = response.get("usage")
        self._remember_usage(usage)
        tokens_in = tokens_out = cached = None
        if isinstance(usage, dict):
            # input_tokens is the whole prompt (cached reads and cache writes
            # are subsets), the same meaning as OpenRouter's prompt_tokens;
            # output_tokens already includes reasoning tokens.
            tokens_in = usage.get("input_tokens")
            tokens_out = usage.get("output_tokens")
            cached = (usage.get("input_tokens_details") or {}).get("cached_tokens") or 0
        text = "".join(texts) if texts else ("".join(refusals) if refusals else None)
        return ModelTurn(
            text=text or None,
            tool_calls=tool_calls,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            cost_usd=openai_cost_usd(self.api_model, usage,
                                     response.get("service_tier")),
            # A completed call with no usage was still billed: unknown, not free.
            cost_unknown=not isinstance(usage, dict),
            cached_tokens=cached,
            finish_reason=finish_reason,
            provider_content=output,
        )
