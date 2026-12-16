import asyncio
import base64
import json
import re
import time
from datetime import datetime, timezone
from typing import Callable

import httpx

from .base import (  # noqa: F401  (MAX_ATTEMPTS/ProviderError re-exported)
    MAX_ATTEMPTS,
    RETRY_CEILING_S,
    ModelTurn,
    ProviderError,
    ToolCall,
    record_provider_attempt,
)

URL = "https://openrouter.ai/api/v1/chat/completions"

# A streaming call reports progress at most this often mid-flight, so a
# think-max turn drips a heartbeat instead of a per-chunk flood. The final
# flush that ends the call ignores this interval.
_PROGRESS_INTERVAL_S = 2.0

# Providers whose OpenRouter endpoint honors explicit Anthropic-style
# cache_control breakpoints. Everyone else (OpenAI, xAI, DeepSeek, ...)
# auto-caches on OpenRouter and must be left untouched.
_CACHE_CONTROL_PREFIXES = ("anthropic/", "google/")

_SECRET_HEADER_TOKENS = ("authorization", "cookie", "apikey", "authtoken", "accesstoken")

class OpenRouterProvider:
    # Recorded in run metrics so a run says which API actually served it.
    route = "openrouter"

    def __init__(self, model: str, api_key: str, backoff_s: float = 2.0,
                 timeout_s: float = 300.0, reasoning: dict | None = None,
                 retry_ceiling_s: float = RETRY_CEILING_S,
                 stream: bool = True,
                 progress_cb: Callable[[dict], None] | None = None):
        self.model = model
        self._headers = {"Authorization": f"Bearer {api_key}"}
        self._api_key = api_key
        self._backoff_s = backoff_s
        self._timeout_s = timeout_s
        self._reasoning = reasoning
        self._retry_ceiling_s = retry_ceiling_s
        # Streaming is the default so a stalled provider read times out per
        # chunk (a true idle timeout) and progress is visible mid-flight; the
        # flag is an escape hatch back to the blocking single-POST path.
        self._stream = stream
        self._progress_cb = progress_cb

    def set_progress_cb(self, cb: Callable[[dict], None] | None) -> None:
        """Wire a progress sink after construction.

        The run dir does not exist when the provider is built, so the run path
        attaches the stream-progress writer here once it does.
        """
        self._progress_cb = cb

    @staticmethod
    def _is_secret_header(name: str) -> bool:
        normalized = re.sub(r"[^a-z0-9]", "", name.lower())
        return any(token in normalized for token in _SECRET_HEADER_TOKENS)

    def _redact_text(self, value: str) -> str:
        return value.replace(self._api_key, "[REDACTED]") if self._api_key else value

    def _redact_bytes(self, value: bytes) -> bytes:
        secret = self._api_key.encode("utf-8")
        return value.replace(secret, b"[REDACTED]") if secret else value

    def redact_transcript_record(self, value):
        """Recursively remove this provider's configured API key everywhere."""
        if isinstance(value, str):
            return self._redact_text(value)
        if isinstance(value, list):
            return [self.redact_transcript_record(item) for item in value]
        if isinstance(value, dict):
            return {key: self.redact_transcript_record(item)
                    for key, item in value.items()}
        return value

    def _headers_record(self, headers) -> dict[str, str]:
        return {
            key: ("[REDACTED]" if self._is_secret_header(key)
                  else self._redact_text(value))
            for key, value in headers.items()
        }

    def _body_record(self, body: bytes) -> dict:
        redacted = self._redact_bytes(body)
        return {
            "body": self._redact_text(redacted.decode("utf-8", errors="replace")),
            "body_base64": base64.b64encode(redacted).decode("ascii"),
        }

    def _request_record(self, request, payload: dict) -> dict:
        if request is None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            return {
                "method": "POST",
                "url": URL,
                "headers": {},
                **self._body_record(body),
            }
        try:
            body = request.content
        except Exception:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        return {
            "method": request.method,
            "url": str(request.url),
            "headers": self._headers_record(request.headers),
            **self._body_record(body),
        }

    def _record_attempt(self, *, attempt: int, started_at: str,
                        started_monotonic: float, payload: dict,
                        response=None, error: Exception | None = None,
                        raw_body: bytes | None = None) -> None:
        request = response.request if response is not None else getattr(error, "request", None)
        response_record = None
        if response is not None:
            # A streamed response is never buffered by httpx, so `.content`
            # would raise; the caller hands us the accumulated SSE bytes.
            body = raw_body if raw_body is not None else response.content
            response_record = {
                "status_code": response.status_code,
                "headers": self._headers_record(response.headers),
                **self._body_record(body),
            }
        record_provider_attempt({
            "provider": "openrouter",
            "attempt": attempt,
            "started_at": started_at,
            "finished_at": datetime.now(timezone.utc).isoformat(),
            "duration_s": time.monotonic() - started_monotonic,
            "request": self._request_record(request, payload),
            "response": response_record,
            "error": None if error is None else {
                "type": f"{type(error).__module__}.{type(error).__qualname__}",
                "message": self._redact_text(str(error)),
                "repr": self._redact_text(repr(error)),
            },
        })

    def _with_cache_control(self, messages: list[dict]) -> list[dict]:
        """Return a copy of ``messages`` with ephemeral cache_control breakpoints
        added for cache_control-eligible models (Anthropic, Google — rolling
        prefix cache). Other models get the list back unchanged. Never mutates
        the caller's objects."""
        if not self.model.startswith(_CACHE_CONTROL_PREFIXES):
            return messages

        _EPHEMERAL = {"type": "ephemeral"}
        out = list(messages)

        def _replace(idx: int, msg: dict) -> None:
            out[idx] = msg

        # 1. Breakpoint on the system message.
        for i, msg in enumerate(out):
            if msg.get("role") == "system":
                content = msg.get("content")
                if isinstance(content, str):
                    new_msg = dict(msg)
                    new_msg["content"] = [{"type": "text", "text": content,
                                           "cache_control": dict(_EPHEMERAL)}]
                    _replace(i, new_msg)
                break

        # 2. Breakpoint on the last message.
        if out:
            last = out[-1]
            content = last.get("content")
            if isinstance(content, str):
                new_last = dict(last)
                new_last["content"] = [{"type": "text", "text": content,
                                        "cache_control": dict(_EPHEMERAL)}]
                out[-1] = new_last
            elif isinstance(content, list) and content:
                new_content = list(content)
                new_content[-1] = {**new_content[-1],
                                   "cache_control": dict(_EPHEMERAL)}
                new_last = dict(last)
                new_last["content"] = new_content
                out[-1] = new_last
            # content is None -> skip the last-message breakpoint.

        return out

    @staticmethod
    def _coerce_seconds(value) -> float | None:
        """Retry-After as a non-negative number of seconds, else None.

        HTTP-date form is accepted by the spec but never observed from
        OpenRouter, and is deliberately not parsed — an unreadable hint falls
        back to plain backoff rather than guessing at a wait.
        """
        if value is None or isinstance(value, bool):
            return None
        try:
            seconds = float(value)
        except (TypeError, ValueError):
            return None
        if seconds != seconds or seconds in (float("inf"), float("-inf")):
            return None
        return seconds if seconds >= 0 else None

    @classmethod
    def _retry_after_from_metadata(cls, metadata) -> float | None:
        """Pull the wait hint out of an already-parsed `error.metadata` block.

        OpenRouter mirrors the upstream limit either as `retry_after_seconds`
        or inside a nested `headers` map; both a 429 body and a mid-stream
        error chunk carry the same shape, so this reads either.
        """
        if not isinstance(metadata, dict):
            return None
        seconds = cls._coerce_seconds(metadata.get("retry_after_seconds"))
        if seconds is not None:
            return seconds
        mirrored = metadata.get("headers")
        if isinstance(mirrored, dict):
            for key, value in mirrored.items():
                if key.lower() == "retry-after":
                    seconds = cls._coerce_seconds(value)
                    if seconds is not None:
                        return seconds
        return None

    @classmethod
    def _retry_after_s(cls, resp) -> float | None:
        """How long the provider asked us to wait, if it said so at all.

        OpenRouter reports the upstream limit in the response *body*
        (`error.metadata.retry_after_seconds`, and a mirrored `headers` map)
        rather than reliably on the 429 itself, so the body is authoritative
        here and the real header is only a fallback. On a streamed response the
        body must already have been read (`aread`) before `.json()` is called.
        """
        try:
            metadata = resp.json()["error"]["metadata"]
        except Exception:
            metadata = None
        seconds = cls._retry_after_from_metadata(metadata)
        if seconds is not None:
            return seconds
        try:
            return cls._coerce_seconds(resp.headers.get("Retry-After"))
        except Exception:
            return None

    def _classify_stream_error(self, error_obj) -> tuple[bool, float | None]:
        """Read an error object (429/5xx code → retryable, plus any wait hint).

        Mid-stream `{"error": ...}` chunks are graded by the same rule as HTTP
        statuses: 429 and 5xx retry, everything else is fatal.
        """
        code = error_obj.get("code") if isinstance(error_obj, dict) else None
        try:
            code = int(code)
        except (TypeError, ValueError):
            code = None
        retryable = code is not None and (code == 429 or code >= 500)
        retry_after = (self._retry_after_from_metadata(error_obj.get("metadata"))
                       if isinstance(error_obj, dict) else None)
        return retryable, retry_after

    @staticmethod
    def _loads_or_none(text: str):
        """Parse JSON, tolerating the whitespace padding some providers wrap an
        error body in. None when the text is not JSON at all."""
        try:
            return json.loads(text.strip())
        except (json.JSONDecodeError, TypeError, ValueError):
            return None

    def _error_envelope_outcome(self, data) -> tuple | None:
        """Grade an ``error``-carrying body that arrived under HTTP 200.

        OpenRouter sometimes returns the upstream failure as
        ``{"error": {"code": ...}}`` with a 200 status and no ``choices`` — the
        old path called ``_parse`` on it and died with KeyError('choices'). Here
        it is classified by the inner code exactly like an HTTP error: 429/5xx
        retry (honoring any wait hint), other codes are fatal. Returns an
        outcome tuple, or None when the body is a normal completion.
        """
        if not isinstance(data, dict) or not data.get("error") or data.get("choices"):
            return None
        error_obj = data["error"]
        retryable, retry_after = self._classify_stream_error(error_obj)
        message = str((error_obj.get("message") if isinstance(error_obj, dict)
                       else error_obj) or error_obj)[:500]
        if retryable:
            return ("retry",
                    ProviderError(f"HTTP 200 error envelope: {message}"),
                    retry_after)
        return ("fatal", ProviderError(f"HTTP 200 error envelope: {message}"))

    @staticmethod
    def _is_empty_assembly(assembled: dict) -> bool:
        """True when an SSE stream yielded nothing usable — the signal that a
        stream-requested call was answered with a non-SSE body instead."""
        choice = assembled["choices"][0]
        message = choice["message"]
        return (not message.get("content") and not message.get("tool_calls")
                and choice.get("finish_reason") is None
                and not assembled.get("usage"))

    async def chat(self, messages: list[dict], tools: list[dict]) -> ModelTurn:
        payload: dict = {
            "model": self.model,
            "messages": self._with_cache_control(messages),
            "usage": {"include": True},
        }
        if tools:
            payload["tools"] = tools
        if self._reasoning:
            payload["reasoning"] = self._reasoning
        if self._stream:
            payload["stream"] = True

        # Progress state is shared across retries so the throttle spans the
        # whole call, and the final flush after the loop clears the file even
        # if every attempt failed.
        call_started_at = datetime.now(timezone.utc).isoformat()
        emit_last = [0.0]

        last_error: Exception | None = None
        waited_s = 0.0
        attempts = 0
        try:
            for attempt in range(MAX_ATTEMPTS):
                attempts = attempt + 1
                started_at = datetime.now(timezone.utc).isoformat()
                started_monotonic = time.monotonic()
                attempt_recorded = False
                retry_after: float | None = None
                try:
                    if self._stream:
                        outcome = await self._stream_once(
                            payload, attempt + 1, started_at, started_monotonic,
                            call_started_at, emit_last)
                    else:
                        outcome = await self._plain_once(
                            payload, attempt + 1, started_at, started_monotonic)
                    # Both helpers record their own attempt before returning.
                    attempt_recorded = True
                    kind = outcome[0]
                    if kind == "ok":
                        return outcome[1]
                    if kind == "fatal":
                        raise outcome[1]
                    last_error, retry_after = outcome[1], outcome[2]
                except httpx.HTTPError as exc:
                    if not attempt_recorded:
                        self._record_attempt(
                            attempt=attempt + 1, started_at=started_at,
                            started_monotonic=started_monotonic, payload=payload,
                            error=exc)
                    attempt_recorded = True
                    last_error = exc
                except BaseException as exc:
                    if not attempt_recorded:
                        self._record_attempt(
                            attempt=attempt + 1, started_at=started_at,
                            started_monotonic=started_monotonic, payload=payload,
                            error=exc)
                    raise
                if attempt == MAX_ATTEMPTS - 1:
                    break
                delay = (retry_after if retry_after is not None
                         else self._backoff_s * (attempt + 1))
                if waited_s + delay > self._retry_ceiling_s:
                    source = ("provider asked for" if retry_after is not None
                              else "backoff wanted")
                    raise ProviderError(
                        f"OpenRouter failed after {attempts} attempts; {source} "
                        f"{delay:.0f}s and the total wait would exceed the "
                        f"{self._retry_ceiling_s:.0f}s ceiling: {last_error}")
                await asyncio.sleep(delay)
                waited_s += delay
            raise ProviderError(f"OpenRouter failed after {attempts} attempts: {last_error}")
        finally:
            if self._stream:
                # The call is over however it ended — retire the progress file.
                self._emit_progress(call_started_at, emit_last,
                                    tokens_out=None, chunks=0, finished=True)

    async def _plain_once(self, payload: dict, attempt: int, started_at: str,
                          started_monotonic: float) -> tuple:
        """One blocking single-POST attempt (the pre-streaming path)."""
        async with httpx.AsyncClient(timeout=self._timeout_s) as client:
            resp = await client.post(URL, json=payload, headers=self._headers)
        self._record_attempt(
            attempt=attempt, started_at=started_at,
            started_monotonic=started_monotonic, payload=payload, response=resp)
        if resp.status_code == 429 or resp.status_code >= 500:
            return ("retry",
                    ProviderError(f"HTTP {resp.status_code}: {resp.text[:500]}"),
                    self._retry_after_s(resp))
        if resp.status_code != 200:
            return ("fatal",
                    ProviderError(f"HTTP {resp.status_code}: {resp.text[:500]}"))
        data = self._loads_or_none(resp.text)
        if not isinstance(data, dict):
            return ("fatal",
                    ProviderError(f"HTTP 200 with unparseable body: {resp.text[:500]}"))
        envelope = self._error_envelope_outcome(data)
        if envelope is not None:
            return envelope
        return ("ok", self._parse(data))

    async def _stream_once(self, payload: dict, attempt: int, started_at: str,
                           started_monotonic: float, call_started_at: str,
                           emit_last: list) -> tuple:
        """One streamed attempt: read SSE, reassemble the non-streaming shape.

        Timeouts apply per read, so a provider that goes silent for
        ``timeout_s`` raises ``httpx.ReadTimeout`` (a true idle timeout) which
        the caller's retry loop treats like any transport error.
        """
        timeout = httpx.Timeout(self._timeout_s)
        async with httpx.AsyncClient(timeout=timeout) as client:
            async with client.stream("POST", URL, json=payload,
                                     headers=self._headers) as resp:
                if resp.status_code != 200:
                    body = await resp.aread()
                    self._record_attempt(
                        attempt=attempt, started_at=started_at,
                        started_monotonic=started_monotonic, payload=payload,
                        response=resp, raw_body=body)
                    text = body.decode("utf-8", errors="replace")[:500]
                    if resp.status_code == 429 or resp.status_code >= 500:
                        return ("retry",
                                ProviderError(f"HTTP {resp.status_code}: {text}"),
                                self._retry_after_s(resp))
                    return ("fatal",
                            ProviderError(f"HTTP {resp.status_code}: {text}"))
                assembled, raw_text, error_obj = await self._consume_sse(
                    resp, call_started_at, emit_last)
        # Recorded after the stream closes, once the full SSE text is in hand.
        self._record_attempt(
            attempt=attempt, started_at=started_at,
            started_monotonic=started_monotonic, payload=payload,
            response=resp, raw_body=raw_text.encode("utf-8"))
        if error_obj is not None:
            retryable, retry_after = self._classify_stream_error(error_obj)
            message = str((error_obj.get("message") if isinstance(error_obj, dict)
                           else error_obj) or error_obj)[:500]
            if retryable:
                return ("retry", ProviderError(f"stream error: {message}"),
                        retry_after)
            return ("fatal", ProviderError(f"stream error: {message}"))
        # A stream-requested call answered with a non-SSE body (a JSON error
        # envelope, often whitespace-padded) yields nothing from the SSE loop.
        # Grade the raw body rather than returning a hollow "successful" turn.
        if self._is_empty_assembly(assembled):
            data = self._loads_or_none(raw_text)
            envelope = self._error_envelope_outcome(data)
            if envelope is not None:
                return envelope
            if isinstance(data, dict) and data.get("choices"):
                return ("ok", self._parse(data))
        # The non-streaming _parse reads tc["id"] and fails loud on a missing
        # one; a streamed slot only gets an id if some fragment carried it. An
        # id=None would flow into the runner and a later tool_result would
        # reference tool_call_id=None, silently corrupting the thread — so retry
        # the whole request rather than accept a headless tool call.
        if any(tc.get("id") is None
               for tc in assembled["choices"][0]["message"]["tool_calls"]):
            return ("retry",
                    ProviderError("stream delivered tool call without id"), None)
        return ("ok", self._parse(assembled))

    async def _consume_sse(self, resp, call_started_at: str,
                           emit_last: list) -> tuple[dict, str, dict | None]:
        """Assemble the deltas of a 2xx SSE stream into one response dict.

        Content fragments concatenate; tool calls are keyed by delta index
        (id/name/type land on the first fragment, arguments accrete); usage and
        finish_reason are taken from whichever chunk carries them. Returns the
        reassembled dict, the raw SSE text (for the wire record), and a
        mid-stream error object if one appeared.
        """
        content_parts: list[str] = []
        tool_calls_by_index: dict = {}
        finish_reason = None
        usage: dict | None = None
        error_obj: dict | None = None
        chunks = 0
        # Live token estimate. OpenRouter only reports real usage on the final
        # pre-[DONE] chunk, so every heartbeat before it would show nothing. We
        # approximate completion tokens as accumulated output chars / 4 (a rough
        # but stable proxy), counting reasoning deltas too — on a think-max turn
        # the reasoning IS the output the operator is waiting on, even though the
        # assembled message discards it.
        est_chars = 0
        raw_lines: list[str] = []
        async for line in resp.aiter_lines():
            raw_lines.append(line)
            # Blank separators and ``: OPENROUTER PROCESSING`` keepalive comments
            # carry no payload, but the read arriving is what resets the idle
            # timeout, so they are legitimate and simply skipped.
            if not line or line.startswith(":"):
                continue
            if not line.startswith("data:"):
                continue
            data = line[len("data:"):].strip()
            if data == "[DONE]":
                break
            try:
                chunk = json.loads(data)
            except json.JSONDecodeError:
                continue
            chunks += 1
            if chunk.get("error"):
                error_obj = chunk["error"]
                break
            for choice in (chunk.get("choices") or []):
                delta = choice.get("delta") or {}
                text = delta.get("content")
                if isinstance(text, str):
                    content_parts.append(text)
                    est_chars += len(text)
                reasoning = delta.get("reasoning")
                if isinstance(reasoning, str):
                    est_chars += len(reasoning)
                for tc in (delta.get("tool_calls") or []):
                    idx = tc.get("index", 0)
                    slot = tool_calls_by_index.setdefault(idx, {
                        "id": None, "type": "function",
                        "function": {"name": None, "arguments": ""}})
                    if tc.get("id") is not None:
                        slot["id"] = tc["id"]
                    if tc.get("type") is not None:
                        slot["type"] = tc["type"]
                    fn = tc.get("function") or {}
                    if fn.get("name") is not None:
                        slot["function"]["name"] = fn["name"]
                    if fn.get("arguments") is not None:
                        slot["function"]["arguments"] += fn["arguments"]
                if choice.get("finish_reason") is not None:
                    finish_reason = choice["finish_reason"]
            if chunk.get("usage"):
                usage = chunk["usage"]
            tokens_out = (usage.get("completion_tokens")
                          if isinstance(usage, dict) else None)
            self._emit_progress(call_started_at, emit_last,
                                tokens_out=tokens_out,
                                tokens_estimate=est_chars // 4,
                                chunks=chunks, finished=False)
        ordered = [tool_calls_by_index[i] for i in sorted(tool_calls_by_index)]
        message = {
            "content": "".join(content_parts) if content_parts else None,
            "tool_calls": ordered,
        }
        assembled = {
            "choices": [{"message": message, "finish_reason": finish_reason}],
            "usage": usage or {},
        }
        return assembled, "\n".join(raw_lines), error_obj

    def _emit_progress(self, started_at: str, emit_last: list, *,
                       tokens_out, chunks: int, finished: bool,
                       tokens_estimate=None) -> None:
        """Fire the progress sink, throttled mid-stream, always on finish.

        A sink that raises must never abort the model call, so its exceptions
        are swallowed.
        """
        if self._progress_cb is None:
            return
        now = time.monotonic()
        if not finished and now - emit_last[0] < _PROGRESS_INTERVAL_S:
            return
        emit_last[0] = now
        try:
            self._progress_cb({
                "tokens_out": tokens_out,
                "tokens_estimate": tokens_estimate,
                "chunks": chunks,
                "started_at": started_at,
                "finished": finished,
            })
        except Exception:
            pass

    @staticmethod
    def _parse(data: dict) -> ModelTurn:
        choice = data["choices"][0]
        message = choice["message"]
        tool_calls = []
        for tc in (message.get("tool_calls") or []):
            name = tc["function"]["name"]
            args_str = tc["function"]["arguments"] or "{}"
            try:
                arguments = json.loads(args_str)
            except json.JSONDecodeError as exc:
                # Don't kill the run here — hand the malformed call to the
                # runner so it can feed the error back to the model.
                tool_calls.append(ToolCall(id=tc["id"], name=name, arguments=None,
                                           raw_arguments=args_str,
                                           parse_error=str(exc)))
                continue
            tool_calls.append(ToolCall(id=tc["id"], name=name, arguments=arguments,
                                       raw_arguments=args_str))
        usage = data.get("usage") or {}
        cached_tokens = (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
        return ModelTurn(
            text=message.get("content"),
            tool_calls=tool_calls,
            tokens_in=usage.get("prompt_tokens"),
            tokens_out=usage.get("completion_tokens"),
            cost_usd=usage.get("cost"),
            cached_tokens=cached_tokens,
            finish_reason=choice.get("finish_reason"),
        )
