# User intent: the direct-vendor providers (Anthropic, OpenAI, Google) share one
# retry loop, one redaction contract and one wire-record shape, so a fix to
# any of them lands for every direct route instead of drifting per vendor.
"""Shared machinery for providers that call a vendor API through its SDK.

A subclass supplies the vendor parts: ``build_params`` (the request body),
``_attempt`` (one wire attempt -> ``("ok", turn) | ("retry", err, wait) |
("fatal", err)``), and the class attributes below. Everything a run relies on
being identical across routes lives here: the attempt budget and retry
ceiling, Retry-After handling, progress emission, and the provider-attempt
record with the configured key redacted from every string.
"""

import asyncio
import base64
import json
import re
import time
from datetime import datetime, timezone
from typing import Callable

from .base import MAX_ATTEMPTS, RETRY_CEILING_S, ProviderError, record_provider_attempt

# A streaming call reports progress at most this often mid-flight, so a
# think-max turn drips a heartbeat instead of a per-chunk flood. The final
# flush that ends the call ignores this interval.
PROGRESS_INTERVAL_S = 2.0
_SECRET_HEADER_TOKENS = ("authorization", "cookie", "apikey", "authtoken", "accesstoken")

# Every reasoning-effort value a contestant slug can carry (``/think-<level>``),
# leanest -> richest. Vendors accept a subset; effective_effort maps onto it.
_LADDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max")


def effective_effort(effort: str, supported: tuple[str, ...] | None) -> str:
    """Map a contestant effort onto the model's supported values.

    Never steps up past the request except where nothing lower exists, and
    never steps down to ``none`` (no reasoning at all is a different mode,
    not a smaller budget): ``minimal`` on a model without it becomes ``low``,
    the same substitution the Anthropic route makes.
    """
    if effort not in _LADDER or effort == "none":
        raise ValueError(f"unknown reasoning effort {effort!r}")
    if supported is None or effort in supported:
        return effort
    reasoning_levels = [e for e in _LADDER[1:] if e in supported]
    if not reasoning_levels:
        raise ValueError(f"model supports no reasoning effort for {effort!r}")
    below = [e for e in reasoning_levels if _LADDER.index(e) < _LADDER.index(effort)]
    if effort == "minimal" or not below:
        return reasoning_levels[0]
    return below[-1]


class SdkProvider:
    # Recorded in run metrics so a run says which API actually served it.
    route: str = ""
    # Vendor name in error messages and the attempt record's "provider" key.
    vendor_label: str = ""
    # Fallback URL for an attempt record when the SDK never built a request.
    request_url: str = ""

    def __init__(self, model: str, api_key: str, backoff_s: float = 2.0,
                 timeout_s: float = 300.0, reasoning: dict | None = None,
                 retry_ceiling_s: float = RETRY_CEILING_S,
                 stream: bool = True,
                 progress_cb: Callable[[dict], None] | None = None,
                 transport=None):
        self.model = model
        self._api_key = api_key
        self._backoff_s = backoff_s
        self._timeout_s = timeout_s
        self._reasoning = reasoning
        self._retry_ceiling_s = retry_ceiling_s
        self._stream = stream
        self._progress_cb = progress_cb
        # Test seam: an httpx2 transport (e.g. MockTransport). None = network.
        self._transport = transport

    def set_progress_cb(self, cb: Callable[[dict], None] | None) -> None:
        """Wire a progress sink after construction (the run dir comes later)."""
        self._progress_cb = cb

    # --- redaction (same contract as OpenRouterProvider) ---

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
        return {key: ("[REDACTED]" if self._is_secret_header(key)
                      else self._redact_text(value))
                for key, value in headers.items()}

    def _body_record(self, body: bytes) -> dict:
        redacted = self._redact_bytes(body)
        return {
            "body": self._redact_text(redacted.decode("utf-8", errors="replace")),
            "body_base64": base64.b64encode(redacted).decode("ascii"),
        }

    # --- vendor hooks ---

    def build_params(self, messages: list[dict], tools: list[dict]) -> dict:
        raise NotImplementedError

    async def _attempt(self, params: dict, attempt: int, call_started_at: str,
                       emit_last: list) -> tuple:
        raise NotImplementedError

    def _lower_bound_cost(self, partial_usage: dict) -> float | None:
        """Cost of usage a failed attempt had already reported (vendor rule)."""
        return None

    def _input_only_usage(self, usage: dict) -> dict | None:
        """A successful call's usage with its output zeroed: what the same prompt costs to read (vendor shape).
        None = this vendor cannot estimate."""
        return None

    def _remember_usage(self, usage) -> None:
        """The latest successful call's usage: the next request's prompt is that conversation plus a little, so
        it prices a later attempt that broke before reporting any usage."""
        self._last_usage = usage if isinstance(usage, dict) else None

    def _failed_attempt_cost(self, partial_usage: dict | None, response) -> tuple[float | None, str]:
        """(cost, basis) of an attempt that broke in transit. The vendor had accepted the request (it streamed
        usage, or sent response headers), so the prompt was read and billed even though no answer arrived.
        partial_usage: priced exactly as reported. Else, with response headers seen: the previous successful
        call's prompt priced as input only (an estimate: this prompt is that one plus the newest tool result).
        Else (a failure before any response, or the first call of a run): nothing to price, so 0 is not claimed."""
        if partial_usage is not None:
            cost = self._lower_bound_cost(partial_usage)
            return (cost, "partial_usage") if cost is not None else (None, "unpriceable")
        last = getattr(self, "_last_usage", None)
        if response is not None and last is not None:
            usage = self._input_only_usage(last)
            cost = self._lower_bound_cost(usage) if usage is not None else None
            return (cost, "previous_prompt_estimate") if cost is not None else (None, "unpriceable")
        return None, "no_usage"

    def _billed_cost(self, usage: dict) -> float | None:
        """Exact cost of a complete rejected response: the same price rule as
        a successful call (each vendor's _lower_bound_cost is that rule)."""
        return self._lower_bound_cost(usage)

    # --- call loop ---

    async def chat(self, messages: list[dict], tools: list[dict]):
        # Exact costs of complete responses rejected during this call (None =
        # billed but unpriceable); see _record_attempt(billed_usage=...).
        self._rejected_costs: list[float | None] = []
        # Costs of attempts that broke in transit after the vendor had accepted the request (see
        # _failed_attempt_cost): billed or probably billed, so they join the call's cost like rejected ones.
        self._failed_attempt_costs: list[float] = []
        try:
            turn = await self._chat_attempts(messages, tools)
        except ProviderError as exc:
            exc.billed_cost_usd, exc.billed_cost_unknown = self._rejected_total()
            failed = sum(self._failed_attempt_costs) if self._failed_attempt_costs else None
            if failed is not None:
                exc.failed_attempts_cost_usd = failed
                if not exc.billed_cost_unknown:
                    exc.billed_cost_usd = (exc.billed_cost_usd or 0.0) + failed
            raise
        return self._fold_failed_attempts(self._fold_rejected(turn))

    def _rejected_total(self) -> tuple[float | None, bool]:
        """(summed cost, unknown) of this call's rejected-but-billed responses."""
        costs = getattr(self, "_rejected_costs", [])
        if any(cost is None for cost in costs):
            return None, True
        return (sum(costs) if costs else None), False

    def _fold_rejected(self, turn):
        """Add the rejected responses' cost to the turn that finally succeeded,
        so the run total counts every billed response. An unpriceable one makes
        the turn's cost unknown (accumulate_cost then makes the run's unknown)."""
        rejected, unknown = self._rejected_total()
        if unknown:
            turn.cost_usd = None
            turn.cost_unknown = True
        elif rejected is not None and turn.cost_usd is not None:
            turn.cost_usd += rejected
        elif rejected is not None:
            # The success itself is unpriced: the total is unknown either way.
            turn.cost_unknown = True
        return turn

    def _fold_failed_attempts(self, turn):
        """Add the transport-failed attempts' cost to the turn that finally succeeded (when its own cost is
        known) and report it apart as turn.failed_attempts_cost_usd."""
        failed = sum(getattr(self, "_failed_attempt_costs", [])) if getattr(self, "_failed_attempt_costs", None) else None
        if failed is None:
            return turn
        turn.failed_attempts_cost_usd = failed
        if turn.cost_usd is not None:
            turn.cost_usd += failed
        return turn

    async def _chat_attempts(self, messages: list[dict], tools: list[dict]):
        params = self.build_params(messages, tools)
        call_started_at = datetime.now(timezone.utc).isoformat()
        emit_last = [0.0]
        last_error: Exception | None = None
        waited_s = 0.0
        attempts = 0
        label = self.vendor_label
        try:
            for attempt in range(MAX_ATTEMPTS):
                attempts = attempt + 1
                outcome = await self._attempt(params, attempts, call_started_at,
                                              emit_last)
                if outcome[0] == "ok":
                    return outcome[1]
                if outcome[0] == "fatal":
                    raise outcome[1]
                last_error, retry_after = outcome[1], outcome[2]
                if attempt == MAX_ATTEMPTS - 1:
                    break
                delay = (retry_after if retry_after is not None
                         else self._backoff_s * (attempt + 1))
                if waited_s + delay > self._retry_ceiling_s:
                    source = ("provider asked for" if retry_after is not None
                              else "backoff wanted")
                    raise ProviderError(
                        f"{label} failed after {attempts} attempts; {source} "
                        f"{delay:.0f}s and the total wait would exceed the "
                        f"{self._retry_ceiling_s:.0f}s ceiling: {last_error}")
                await asyncio.sleep(delay)
                waited_s += delay
            raise ProviderError(f"{label} failed after {attempts} attempts: {last_error}")
        finally:
            if self._stream:
                self._emit_progress(call_started_at, emit_last, tokens_out=None,
                                    chunks=0, finished=True)

    @staticmethod
    def _retry_after_s(headers) -> float | None:
        """The wait the API asked for (retry-after-ms wins), else None."""
        if headers is None:
            return None
        for name, scale in (("retry-after-ms", 1000.0), ("retry-after", 1.0)):
            raw = headers.get(name)
            if raw is None:
                continue
            try:
                seconds = float(raw) / scale
            except (TypeError, ValueError):
                continue
            if seconds == seconds and 0 <= seconds < float("inf"):
                return seconds
        return None

    def _record_attempt(self, *, attempt: int, started_at: str,
                        started_monotonic: float, params: dict, request, response,
                        response_body: bytes | None, status: int | None, headers,
                        error: BaseException | None,
                        partial_usage: dict | None = None,
                        billed_usage: dict | None = None,
                        body_kind: str = "assembled_message",
                        transport_failed: bool = False) -> None:
        if request is not None:
            try:
                body = request.content
            except Exception:
                body = json.dumps(params, ensure_ascii=False).encode("utf-8")
            request_record = {"method": request.method, "url": str(request.url),
                              "headers": self._headers_record(request.headers),
                              **self._body_record(body)}
        else:
            request_record = {"method": "POST", "url": self.request_url, "headers": {},
                              **self._body_record(json.dumps(
                                  params, ensure_ascii=False).encode("utf-8"))}
        response_record = None
        if response_body is not None:
            if headers is None and response is not None:
                headers = response.headers
            response_record = {
                "status_code": status,
                "headers": self._headers_record(headers or {}),
                # The SDK consumes the SSE stream; on success the body is the
                # assembled response it produced, not the raw event text.
                "body_kind": body_kind if error is None else "error",
                **self._body_record(response_body),
            }
        record = {
            "provider": self.route,
            "attempt": attempt,
            "started_at": started_at,
            "finished_at": datetime.now(timezone.utc).isoformat(),
            "duration_s": time.monotonic() - started_monotonic,
            "request": request_record,
            "response": response_record,
            "error": None if error is None else {
                "type": f"{type(error).__module__}.{type(error).__qualname__}",
                "message": self._redact_text(str(error)),
                "repr": self._redact_text(repr(error)),
            },
        }
        if partial_usage is not None:
            # A stream that broke after reporting usage may still be billed.
            # This LOWER BOUND is recorded on the attempt; when the attempt broke in transit
            # (transport_failed) it also joins the call's cost below.
            record["partial_usage"] = partial_usage
            record["lower_bound_cost_usd"] = self._lower_bound_cost(partial_usage)
        if transport_failed and error is not None and billed_usage is None:
            cost, basis = self._failed_attempt_cost(partial_usage, response)
            record["failed_attempt_cost_usd"] = cost
            record["failed_attempt_cost_basis"] = basis
            if cost is not None:
                if not hasattr(self, "_failed_attempt_costs"):
                    self._failed_attempt_costs = []
                self._failed_attempt_costs.append(cost)
        if billed_usage is not None:
            # A COMPLETE response the provider rejected (a failed response, a
            # malformed turn it resamples): billed exactly per its usage, so
            # the cost is added to the call's cost (chat), not just recorded.
            cost = self._billed_cost(billed_usage)
            record["billed_usage"] = billed_usage
            record["billed_cost_usd"] = cost
            if not hasattr(self, "_rejected_costs"):
                self._rejected_costs = []
            self._rejected_costs.append(cost)
        record_provider_attempt(record)

    def _emit_progress(self, started_at: str, emit_last: list, *, tokens_out,
                       chunks: int, finished: bool, tokens_estimate=None) -> None:
        """Fire the progress sink, throttled mid-stream, always on finish. A
        sink that raises must never abort the model call."""
        if self._progress_cb is None:
            return
        now = time.monotonic()
        if not finished and now - emit_last[0] < PROGRESS_INTERVAL_S:
            return
        emit_last[0] = now
        try:
            self._progress_cb({"tokens_out": tokens_out,
                               "tokens_estimate": tokens_estimate,
                               "chunks": chunks, "started_at": started_at,
                               "finished": finished})
        except Exception:
            pass
