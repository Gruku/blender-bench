# User intent: run `google/gemini-*` contestants against Google directly (the
# Gemini Developer API with the user's key, or Vertex AI on their project),
# not via OpenRouter, behaving like the other direct providers for the
# runners: same streaming/progress, retries, wire records, redaction, refusal
# handling and error type.
"""Google Gemini provider (google-genai SDK; Gemini API or Vertex AI).

The runners keep an OpenAI-chat-shaped message list. This module translates it
to Gemini ``contents`` on every call and translates the response back into a
provider-neutral ``ModelTurn``.

Stateless reasoning round-trip: Gemini 3+ models return a ``thought_signature``
on their parts (always on the first function call of a turn) and reject a
function-calling turn whose signatures are missing. Every part of a model turn
is returned as ``ModelTurn.provider_content`` (JSON, signatures as base64); the
runner stores it on the assistant message it appends and this provider
replays it verbatim on the next call, so the model keeps its reasoning chain
across tool calls without any server-side state.

Tool results: the function responses of one model turn go back together in
one user turn, in call order. A screenshot the runner adds after a tool result
travels inside that function response (multimodal function responses) on
models that support it, and otherwise as an image part of the same user turn.
"""

import copy
import json
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx2
from google import genai
from google.genai import errors as genai_errors
from google.genai import types

from .base import ModelTurn, ProviderError, ToolCall
from .pricing import GOOGLE_RATE_CARDS, google_cost_usd
from .routing import GOOGLE_BACKEND_VERTEX, GoogleCredentials
from .sdk_base import SdkProvider, effective_effort

# Pinned so a stray GOOGLE_GEMINI_BASE_URL / GOOGLE_VERTEX_BASE_URL can never
# silently redirect a benchmark contestant.
GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com/"


# The SDK's multi-region locations (google.genai._api_client); a fallback
# copy keeps this module importable if the private name moves.
try:
    from google.genai._api_client import _MULTI_REGIONAL_LOCATIONS as VERTEX_MULTI_REGIONS
except ImportError:  # pragma: no cover
    VERTEX_MULTI_REGIONS = frozenset({"us", "eu"})


def vertex_base_url(location: str) -> str:
    """Vertex AI endpoint for ``location``, by the SDK's own rule: ``global``
    has no region prefix, multi-regions (``us``, ``eu``) use
    ``aiplatform.<mr>.rep.googleapis.com``, regions ``<region>-aiplatform``.
    Pinned here (not derived by the SDK) so GOOGLE_VERTEX_BASE_URL can never
    redirect a call."""
    if location == "global":
        return "https://aiplatform.googleapis.com/"
    if not re.fullmatch(r"[a-z0-9-]+", location):
        raise ValueError(f"invalid Vertex AI location {location!r}")
    if location in VERTEX_MULTI_REGIONS:
        return f"https://aiplatform.{location}.rep.googleapis.com/"
    return f"https://{location}-aiplatform.googleapis.com/"


_MINIMAL_TO_HIGH = ("minimal", "low", "medium", "high")
_LOW_TO_HIGH = ("low", "medium", "high")
_LOW_TO_XHIGH = ("low", "medium", "high", "xhigh")


@dataclass(frozen=True)
class ModelProfile:
    # thinking_level values the model accepts, leanest -> richest.
    levels: tuple[str, ...]
    # Images may travel inside a function response (Gemini 3+).
    multimodal_tool_results: bool = True


# Sources (fetched 2026-11-15): "Levels Supported" table,
# https://ai.google.dev/gemini-api/docs/thinking ; multimodal function
# responses ("available for Gemini 3 series models", and Gemini 4 succeeds
# them), https://ai.google.dev/gemini-api/docs/function-calling?generate-content=true#multimodal .
# Every model here is priced in pricing.GOOGLE_RATE_CARDS too.
_PROFILES: dict[str, ModelProfile] = {
    "gemini-4-carbon":        ModelProfile(_LOW_TO_HIGH),
    "gemini-4-argon":         ModelProfile(_LOW_TO_HIGH),
    # Neon (fetched 2026-11-21): "low, medium, high, xhigh"; rejects minimal.
    "gemini-4-neon":          ModelProfile(_LOW_TO_XHIGH),
    "gemini-4-hydrogen":      ModelProfile(_LOW_TO_XHIGH),
    "gemini-3.8-flash":       ModelProfile(_LOW_TO_HIGH),
    "gemini-3.6-flash":       ModelProfile(_MINIMAL_TO_HIGH),
    "gemini-3.5-flash-lite":  ModelProfile(_MINIMAL_TO_HIGH),
    "gemini-3.1-flash-lite":  ModelProfile(_MINIMAL_TO_HIGH),
    "gemini-3.1-pro-preview": ModelProfile(_LOW_TO_HIGH),
    "gemini-3-flash-preview": ModelProfile(_MINIMAL_TO_HIGH),
}


def api_model_id(model: str) -> str:
    """OpenRouter-style ``google/gemini-4-pro`` -> API ``gemini-4-pro``.

    Every model the direct route serves (``known_api_model_ids``) has the
    same id on OpenRouter and on Google; ids that differ or exist only on
    OpenRouter are not known and stay on the OpenRouter route.
    """
    return model.removeprefix("google/")


def known_api_model_ids() -> frozenset[str]:
    """Models the direct Google route serves: profiled AND priced here (a
    direct run must know both how to think and what it costs)."""
    return frozenset(_PROFILES) & frozenset(GOOGLE_RATE_CARDS)


def model_profile(api_id: str) -> ModelProfile:
    profile = _PROFILES.get(api_id)
    if profile is None:
        raise ValueError(f"{api_id} is not a known Gemini model")
    return profile


def thinking_config(api_id: str, reasoning: dict | None) -> dict:
    """The ``thinking_config`` for a contestant's ``reasoning``.

    Thought summaries are always requested (they make transcripts readable,
    the way the Anthropic route asks for summarized thinking; they cost no
    extra tokens). No reasoning -> no level: the model runs its API default,
    which is what OpenRouter sent upstream.
    """
    config: dict = {"include_thoughts": True}
    if reasoning:
        if not isinstance(reasoning, dict) or set(reasoning) != {"effort"}:
            raise ValueError(
                f"{api_id}: only reasoning {{effort: <level>}} maps to the "
                f"Gemini API, got {reasoning!r}")
        level = effective_effort(reasoning["effort"], model_profile(api_id).levels)
        config["thinking_level"] = level.upper()
    return config


# --- OpenAI-chat history -> Gemini contents ----------------------------------

_DATA_URL_RE = re.compile(r"^data:(image/[A-Za-z0-9.+-]+);base64,(.*)$", re.S)


def _image_blob(url: str) -> dict:
    match = _DATA_URL_RE.match(url or "")
    if not match:
        raise ProviderError("only base64 data-URL images can be sent to Gemini")
    # base64 text, not bytes: the request stays JSON (for wire records), and
    # the SDK decodes it into the Blob.
    return {"mime_type": match.group(1), "data": match.group(2)}


def _user_parts(content) -> list[dict]:
    if content is None:
        return []
    if isinstance(content, str):
        return [{"text": content}] if content else []
    parts = []
    for part in content:
        kind = part.get("type")
        if kind == "text":
            if part.get("text"):
                parts.append({"text": part["text"]})
        elif kind == "image_url":
            image = part.get("image_url") or {}
            url = image.get("url") if isinstance(image, dict) else image
            if url:
                parts.append({"inline_data": _image_blob(url)})
        else:
            raise ProviderError(f"unsupported message content part: {kind!r}")
    return parts


def _text_only(content) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    return "".join(p.get("text") or "" for p in content if p.get("type") == "text")


def _is_image_only(parts: list[dict]) -> bool:
    return bool(parts) and all("inline_data" in p for p in parts)


def to_gemini_request(messages: list[dict], multimodal_tool_results: bool = True
                      ) -> tuple[str | None, list[dict]]:
    """Translate OpenAI-chat ``messages`` -> (system instruction, contents).

    - system -> the system instruction (joined, in order)
    - user -> a user turn of text / inline_data parts
    - assistant -> a model turn: its recorded ``provider_content`` (the turn's
      own parts, thought signatures included) verbatim when present, else
      text plus function_call parts
    - tool -> a function_response part; the responses to one model turn
      share one user turn, in order
    - an image-only user message right after a tool result (the runner's
      screenshot) joins that function response (``multimodal_tool_results``)
      or, otherwise, the same user turn as an image part
    """
    system: list[str] = []
    contents: list[dict] = []
    # tool_call_id -> (function name, the API's own call id or None)
    calls: dict[str, tuple[str, str | None]] = {}
    # The user turn currently collecting function responses (None when closed).
    responses_turn: dict | None = None
    last_response: dict | None = None

    for msg in messages:
        role = msg.get("role")
        if role == "system":
            text = _text_only(msg.get("content"))
            if text:
                system.append(text)
            continue
        if role == "assistant":
            responses_turn = last_response = None
            native = msg.get("provider_content")
            if native is not None:
                parts = copy.deepcopy(native)
            else:
                parts = []
                text = _text_only(msg.get("content"))
                if text:
                    parts.append({"text": text})
                for tc in msg.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    try:
                        args = json.loads(fn.get("arguments") or "{}")
                    except json.JSONDecodeError:
                        args = {}
                    parts.append({"function_call": {
                        "name": fn.get("name"),
                        "args": args if isinstance(args, dict) else {}}})
            fc_parts = [p["function_call"] for p in parts if p.get("function_call")]
            for tc, fc in zip(msg.get("tool_calls") or [], fc_parts):
                calls[tc["id"]] = (fc.get("name") or (tc.get("function") or {}).get("name"),
                                   fc.get("id"))
            if parts:
                contents.append({"role": "model", "parts": parts})
            continue
        if role == "tool":
            call_id = msg.get("tool_call_id")
            if call_id not in calls:
                raise ProviderError(f"tool result for unknown call {call_id!r}")
            name, native_id = calls[call_id]
            content = msg.get("content")
            response: dict = {"name": name,
                              "response": {"output": _text_only(content)}}
            if native_id:
                response["id"] = native_id
            images = [p for p in _user_parts(content) if "inline_data" in p] \
                if isinstance(content, list) else []
            if responses_turn is None:
                responses_turn = {"role": "user", "parts": []}
                contents.append(responses_turn)
            responses_turn["parts"].append({"function_response": response})
            last_response = response
            for image in images:
                _attach_image(responses_turn, last_response, image,
                              multimodal_tool_results)
            continue
        if role == "user":
            parts = _user_parts(msg.get("content"))
            if not parts:
                continue
            if responses_turn is not None and _is_image_only(parts):
                for image in parts:
                    _attach_image(responses_turn, last_response, image,
                                  multimodal_tool_results)
                continue
            responses_turn = last_response = None
            if contents and contents[-1]["role"] == "user":
                contents[-1]["parts"].extend(parts)
            else:
                contents.append({"role": "user", "parts": parts})
            continue
        raise ProviderError(f"unsupported message role: {role!r}")
    return ("\n\n".join(system) or None), contents


def _attach_image(turn: dict, response: dict | None, image: dict,
                  multimodal: bool) -> None:
    if multimodal and response is not None:
        response.setdefault("parts", []).append({"inline_data": image["inline_data"]})
    else:
        turn["parts"].append(image)


def to_gemini_tools(tools: list[dict]) -> list[dict]:
    """Chat-completions function tools -> one Gemini tool of function
    declarations. The schema goes as ``parameters_json_schema`` (plain JSON
    Schema, as MCP produces it) rather than the OpenAPI-subset ``parameters``."""
    declarations = []
    for tool in tools:
        fn = tool.get("function") or tool
        entry = {"name": fn["name"],
                 "parameters_json_schema": fn.get("parameters") or {
                     "type": "object", "properties": {}}}
        if fn.get("description"):
            entry["description"] = fn["description"]
        declarations.append(entry)
    return [{"function_declarations": declarations}] if declarations else []


# --- response assembly --------------------------------------------------------

def merge_streamed_parts(parts: list[dict], new_parts: list[dict]) -> None:
    """Fold one stream chunk's parts into ``parts`` (in place) so the result
    equals the unstreamed response: text deltas of the same kind (thought or
    answer) join one part; a function call is always its own part. A thought
    signature closes the part it lands on -- it may arrive on a final chunk
    with empty text, and belongs to the text streamed before it."""
    for part in new_parts:
        part = dict(part)
        if set(part) <= {"text", "thought"} and not part.get("text"):
            # An empty text chunk carries nothing (the API rejects empty text
            # parts on replay); a signature-bearing one is handled below.
            continue
        last = parts[-1] if parts else None
        is_text = "text" in part and not part.get("function_call")
        if (is_text and last is not None and "text" in last
                and not last.get("function_call")
                and bool(last.get("thought")) == bool(part.get("thought"))
                and "thought_signature" not in last
                and set(part) <= {"text", "thought", "thought_signature"}
                and set(last) <= {"text", "thought"}):
            last["text"] = last["text"] + part["text"]
            if "thought_signature" in part:
                last["thought_signature"] = part["thought_signature"]
            continue
        if (set(part) == {"thought_signature"} or
                (set(part) <= {"text", "thought_signature"} and not part.get("text")
                 and "thought_signature" in part)):
            if last is not None and "thought_signature" not in last:
                last["thought_signature"] = part["thought_signature"]
                continue
        parts.append(part)


# Gemini finish reasons that are the model declining (a safety stop), not a
# truncation: the run ends "refused", like Anthropic's stop_reason "refusal".
_REFUSAL_FINISH = {"SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT",
                   "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT",
                   "IMAGE_RECITATION", "MODEL_ARMOR", "LANGUAGE"}
# The model produced an unusable turn; sampling again can fix it.
_RESAMPLE_FINISH = {"MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL",
                    "MALFORMED_RESPONSE"}

# Google RPC statuses (error.status) worth another attempt.
_RETRYABLE_STATUSES = {"RESOURCE_EXHAUSTED", "UNAVAILABLE", "INTERNAL",
                       "DEADLINE_EXCEEDED", "ABORTED"}


def _duration_s(value) -> float | None:
    """A google.protobuf.Duration in JSON ("37s", "1.5s") as seconds."""
    if not isinstance(value, str) or not value.endswith("s"):
        return None
    try:
        seconds = float(value[:-1])
    except ValueError:
        return None
    return seconds if 0 <= seconds < float("inf") else None


def retry_delay_s(error_body) -> float | None:
    """The wait a Google error asks for: ``google.rpc.RetryInfo.retryDelay``
    in ``error.details`` (what a 429 carries), else None."""
    if not isinstance(error_body, dict):
        return None
    error = error_body.get("error", error_body)
    details = error.get("details") if isinstance(error, dict) else None
    for detail in details if isinstance(details, list) else []:
        if (isinstance(detail, dict)
                and str(detail.get("@type", "")).endswith("google.rpc.RetryInfo")):
            return _duration_s(detail.get("retryDelay"))
    return None


# --- the provider ------------------------------------------------------------

class GeminiProvider(SdkProvider):
    route = "google"
    vendor_label = "Google"

    def __init__(self, model: str, credentials: GoogleCredentials,
                 auth_credentials=None, **kwargs):
        super().__init__(model, credentials.api_key or "", **kwargs)
        self.api_model = api_model_id(model)
        self._creds = credentials
        # Recorded in run metrics: which Google API served the run.
        self.backend = credentials.backend
        # Test seam / explicit credentials for Vertex AI. None = Application
        # Default Credentials, resolved by the SDK on the first request.
        self._auth_credentials = auth_credentials
        self._profile = model_profile(self.api_model)
        # Validated at construction so a bad reasoning config fails the run
        # before any Blender work, not on the first model call.
        self._thinking = thinking_config(self.api_model, self._reasoning)
        if self.backend == GOOGLE_BACKEND_VERTEX:
            self._base_url = vertex_base_url(credentials.location or "global")
            self.request_url = (
                f"{self._base_url}v1/projects/{credentials.project}/locations/"
                f"{credentials.location}/publishers/google/models/"
                f"{self.api_model}:streamGenerateContent")
        else:
            self._base_url = GEMINI_API_BASE_URL
            self.request_url = (f"{self._base_url}v1beta/models/{self.api_model}"
                                f":streamGenerateContent")

    # --- request construction ---

    def build_params(self, messages: list[dict], tools: list[dict]) -> dict:
        """The exact generate_content request for this call (JSON-safe).

        Sampling params, max_output_tokens, safety settings and service tier
        are never sent, matching what OpenRouter forwarded: the model's
        defaults apply.
        """
        system, contents = to_gemini_request(
            messages, self._profile.multimodal_tool_results)
        config: dict = {"thinking_config": copy.deepcopy(self._thinking),
                        # Function calls come back to the runner; the SDK must
                        # never execute anything itself.
                        "automatic_function_calling": {"disable": True}}
        if system:
            config["system_instruction"] = system
        if tools:
            config["tools"] = to_gemini_tools(tools)
        return {"model": self.api_model, "contents": contents, "config": config}

    def _client(self, seen: dict) -> genai.Client:
        async def on_request(request):
            # The SDK turns its timeout into an X-Server-Timeout header, a
            # server-side deadline for the WHOLE call; a long thinking turn
            # must not be cut at the idle timeout, so only the client's
            # per-read timeout applies.
            request.headers.pop("x-server-timeout", None)
            seen["request"] = request

        async def on_response(response):
            seen["response"] = response

        http_client = httpx2.AsyncClient(
            transport=self._transport, timeout=httpx2.Timeout(self._timeout_s),
            event_hooks={"request": [on_request], "response": [on_response]})
        seen["http_client"] = http_client
        http_options = types.HttpOptions(
            base_url=self._base_url, timeout=int(self._timeout_s * 1000),
            httpx_async_client=http_client,
            # Pinned (GOOGLE_GENAI_API_VERSION must not change it): the
            # Gemini API documents generateContent with thinking levels and
            # multimodal function responses on v1beta; Vertex AI's GA is v1.
            api_version="v1" if self.backend == GOOGLE_BACKEND_VERTEX else "v1beta")
        # vertexai is always explicit, and project/location/key always passed,
        # so GOOGLE_GENAI_USE_VERTEXAI, GOOGLE_CLOUD_PROJECT/LOCATION and
        # GOOGLE_API_KEY/GEMINI_API_KEY in the environment never change which
        # API or account serves the call (the SDK prefers explicit values).
        if self.backend == GOOGLE_BACKEND_VERTEX:
            if self._auth_credentials is None:
                # Discovered once per provider and reused across attempts and
                # calls; the SDK refreshes the token on this object as needed.
                import google.auth
                self._auth_credentials, _project = google.auth.default(
                    scopes=["https://www.googleapis.com/auth/cloud-platform"])
            return genai.Client(vertexai=True, project=self._creds.project,
                                location=self._creds.location,
                                credentials=self._auth_credentials,
                                http_options=http_options)
        return genai.Client(vertexai=False, api_key=self._api_key,
                            http_options=http_options)

    def _sdk_args(self, params: dict) -> dict:
        return {"model": params["model"],
                "contents": [types.Content.model_validate(c) for c in params["contents"]],
                "config": types.GenerateContentConfig.model_validate(params["config"])}

    # --- one wire attempt ---

    async def _attempt(self, params: dict, attempt: int, call_started_at: str,
                       emit_last: list) -> tuple:
        """One wire attempt -> ("ok", turn) | ("retry", err, wait) | ("fatal", err).
        Always records exactly one provider attempt."""
        started_at = datetime.now(timezone.utc).isoformat()
        started_monotonic = time.monotonic()
        seen: dict = {}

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
            client = self._client(seen)
            args = self._sdk_args(params)
            if self._stream:
                response = await self._stream_response(client, args, call_started_at,
                                                       emit_last)
            else:
                result = await client.aio.models.generate_content(**args)
                response = result.model_dump(mode="json", exclude_none=True)
        except genai_errors.APIError as exc:
            body = exc.details if isinstance(exc.details, dict) else {
                "error": {"code": exc.code, "status": exc.status,
                          "message": exc.message}}
            headers = getattr(exc.response, "headers", None)
            record(response_body=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                   status=exc.code, headers=headers, error=exc)
            return self._classify_api_error(exc, body, headers)
        except httpx2.HTTPError as exc:
            # Connect/read timeouts and transport failures, before or during
            # the stream: retry like any other transport error so the runner
            # sees ProviderError and the scene is salvaged.
            record(error=exc, transport_failed=True)
            return ("retry", ProviderError(
                f"connection error: {type(exc).__name__}: "
                f"{self._redact_text(str(exc))}"), None)
        except _TruncatedStream as exc:
            # The stream closed early (no chunk, or no finish reason): the
            # turn is incomplete, so sample it again.
            record(error=exc, partial_usage=exc.usage, transport_failed=True)
            return ("retry", ProviderError(str(exc)), None)
        except (json.JSONDecodeError, genai_errors.UnknownApiResponseError) as exc:
            # A truncated SSE event the SDK could not parse.
            record(error=exc, transport_failed=True)
            return ("retry", ProviderError(
                "stream interrupted: undecodable event: "
                f"{self._redact_text(str(exc))[:300]}"), None)
        except RuntimeError as exc:
            if "resolve API token" not in str(exc):
                record(error=exc)
                raise
            record(error=exc)
            return ("fatal", ProviderError(_ADC_HINT_PREFIX + self._redact_text(str(exc))
                                           + _ADC_HINT))
        except (ValueError, TypeError) as exc:
            # The SDK rejected the request or credentials before sending.
            record(error=exc)
            return ("fatal", ProviderError(
                f"Google client error: {self._redact_text(str(exc))}"))
        except BaseException as exc:
            if _is_auth_error(exc):
                record(error=exc)
                return ("fatal", ProviderError(
                    f"Google credentials error ({type(exc).__name__}): "
                    f"{self._redact_text(str(exc))}{_ADC_HINT}"))
            record(error=exc)
            raise
        finally:
            http_client = seen.get("http_client")
            if http_client is not None:
                await http_client.aclose()

        body = json.dumps(response, ensure_ascii=False).encode("utf-8")
        candidate = (response.get("candidates") or [{}])[0]
        finish = candidate.get("finish_reason")
        if finish in _RESAMPLE_FINISH:
            err = ProviderError(f"model turn unusable (finish_reason={finish}): "
                                f"{(candidate.get('finish_message') or '')[:300]}")
            usage = response.get("usage_metadata")
            # A complete, billed response: its cost joins the call's cost.
            # Missing usage ({}) prices as None -> the cost becomes unknown.
            record(response_body=body, status=status_code(), error=err,
                   billed_usage=usage if isinstance(usage, dict) else {})
            return ("retry", err, None)
        if finish == "MISSING_THOUGHT_SIGNATURE":
            # Our replay dropped a signature: a harness bug, never transient.
            err = ProviderError("Gemini rejected the turn: missing thought signature")
            record(response_body=body, status=status_code(), error=err)
            return ("fatal", err)
        record(response_body=body, status=status_code())
        return ("ok", self._parse(response))

    def _lower_bound_cost(self, partial_usage: dict) -> float | None:
        return google_cost_usd(self.api_model, partial_usage, self.backend,
                               self._creds.location)

    def _input_only_usage(self, usage: dict) -> dict | None:
        return {**usage, "candidates_token_count": 0, "thoughts_token_count": 0}

    async def _stream_response(self, client, args: dict, call_started_at: str,
                               emit_last: list) -> dict:
        """Consume the stream -> one response dict shaped like an unstreamed
        GenerateContentResponse (parts merged, last finish reason and usage)."""
        chunks = 0
        est_chars = 0
        parts: list[dict] = []
        merged: dict = {}
        candidate_extra: dict = {}
        stream = await client.aio.models.generate_content_stream(**args)
        async for chunk in stream:
            chunks += 1
            data = chunk.model_dump(mode="json", exclude_none=True)
            data.pop("sdk_http_response", None)
            for key in ("usage_metadata", "model_version", "response_id",
                        "prompt_feedback", "create_time"):
                if key in data:
                    merged[key] = data[key]
            candidates = data.get("candidates") or []
            if candidates:
                cand = candidates[0]
                new_parts = (cand.get("content") or {}).get("parts") or []
                for part in new_parts:
                    est_chars += len(part.get("text") or "")
                    if part.get("function_call"):
                        est_chars += len(json.dumps(part["function_call"].get("args") or {}))
                merge_streamed_parts(parts, new_parts)
                for key, value in cand.items():
                    if key != "content":
                        candidate_extra[key] = value
            self._emit_progress(call_started_at, emit_last, tokens_out=None,
                                tokens_estimate=est_chars // 4, chunks=chunks,
                                finished=False)
        if chunks == 0:
            raise _TruncatedStream("stream ended without a response", None)
        blocked = (merged.get("prompt_feedback") or {}).get("block_reason")
        if not blocked and not candidate_extra.get("finish_reason"):
            usage = merged.get("usage_metadata")
            raise _TruncatedStream("stream ended without a finish reason (truncated)",
                                   usage if isinstance(usage, dict) else None)
        merged["candidates"] = [{**candidate_extra,
                                 "content": {"role": "model", "parts": parts}}]
        return merged

    # --- error classification ---

    def _classify_api_error(self, exc, body: dict, headers) -> tuple:
        """429 throttling, 408 and 5xx retry, honouring RetryInfo.retryDelay
        (else a Retry-After header); everything else -- bad requests,
        permission/billing failures, unknown models -- is fatal."""
        code = exc.code
        status = exc.status
        detail = self._redact_text(str(exc.message or ""))[:500]
        tags = " ".join(t for t in (f"HTTP {code}", status) if t)
        err = ProviderError(f"{tags}: {detail}")
        retryable = (code in (408, 429) or (isinstance(code, int) and code >= 500)
                     or status in _RETRYABLE_STATUSES)
        if not retryable:
            return ("fatal", err)
        wait = retry_delay_s(body)
        if wait is None:
            wait = self._retry_after_s(headers)
        return ("retry", err, wait)

    # --- response -> ModelTurn ---

    def _parse(self, response: dict) -> ModelTurn:
        candidate = (response.get("candidates") or [{}])[0]
        parts = (candidate.get("content") or {}).get("parts") or []
        finish = candidate.get("finish_reason")
        blocked = (response.get("prompt_feedback") or {}).get("block_reason")
        texts = [p["text"] for p in parts
                 if p.get("text") and not p.get("thought")]
        fc_parts = [p["function_call"] for p in parts if p.get("function_call")]

        if blocked or finish in _REFUSAL_FINISH:
            finish_reason = "refusal"
        elif finish == "MAX_TOKENS":
            finish_reason = "length"
        elif fc_parts:
            finish_reason = "tool_calls"
        else:
            finish_reason = "stop"

        tool_calls: list[ToolCall] = []
        if finish_reason != "refusal":
            for index, fc in enumerate(fc_parts):
                args = fc.get("args")
                raw = json.dumps(args if args is not None else {}, ensure_ascii=False)
                # Gemini API calls may carry no id: synthesize a stable one
                # (the replayed provider_content keeps the native shape).
                call_id = fc.get("id") or f"gemini_call_{index}"
                if finish_reason == "length" and index == len(fc_parts) - 1:
                    tool_calls.append(ToolCall(
                        id=call_id, name=fc.get("name"), arguments=None,
                        raw_arguments=raw,
                        parse_error="tool arguments truncated (MAX_TOKENS)"))
                elif args is not None and not isinstance(args, dict):
                    tool_calls.append(ToolCall(
                        id=call_id, name=fc.get("name"), arguments=None,
                        raw_arguments=raw,
                        parse_error="tool arguments are not an object"))
                else:
                    tool_calls.append(ToolCall(id=call_id, name=fc.get("name"),
                                               arguments=args or {},
                                               raw_arguments=raw))

        usage = response.get("usage_metadata")
        self._remember_usage(usage)
        tokens_in = tokens_out = cached = None
        if isinstance(usage, dict):
            # prompt_token_count is the whole prompt (cached tokens are a
            # subset), like OpenRouter's prompt_tokens. Output = visible
            # candidates + thinking, both billed as output. The API omits
            # zero counts, so an absent bucket is 0.
            tokens_in = usage.get("prompt_token_count")
            tokens_out = ((usage.get("candidates_token_count") or 0)
                          + (usage.get("thoughts_token_count") or 0))
            cached = usage.get("cached_content_token_count") or 0
        return ModelTurn(
            text="".join(texts) or None,
            tool_calls=tool_calls,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            cost_usd=google_cost_usd(self.api_model, usage, self.backend,
                                     self._creds.location),
            # A completed call with no usage was still billed: unknown, not free.
            cost_unknown=not isinstance(usage, dict),
            cached_tokens=cached,
            finish_reason=finish_reason,
            provider_content=parts,
        )


class _TruncatedStream(Exception):
    """The response stream closed before the model finished its turn."""

    def __init__(self, message: str, usage: dict | None):
        super().__init__(message)
        self.usage = usage


_ADC_HINT_PREFIX = "Google credentials error: "
_ADC_HINT = (" -- for Vertex AI run `gcloud auth application-default login` "
             "or set GOOGLE_APPLICATION_CREDENTIALS")


def _is_auth_error(exc: BaseException) -> bool:
    """google-auth failures (no ADC, expired refresh token) -- never retried."""
    module = type(exc).__module__ or ""
    return module.startswith("google.auth")

