import copy
import time
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Protocol

# Upstream rate limits are usually short and self-clearing, so a few extra
# attempts buy far more than they cost. The ceiling is what keeps a provider
# that asks for a multi-minute wait from silently eating the run's wall clock:
# past it we stop retrying and let the run fail into salvage instead. Shared by
# every provider so a contestant's route never changes its retry budget.
MAX_ATTEMPTS = 5
RETRY_CEILING_S = 90.0


class ProviderError(Exception):
    """A model call failed for good. Runners catch this to salvage the scene.

    ``billed_cost_usd`` / ``billed_cost_unknown`` carry what the failed call
    was still billed for: complete responses the provider received and
    rejected (see SdkProvider). Runners fold them into the run total with
    accumulate_cost, exactly like a successful turn's cost.
    """

    billed_cost_usd: float | None = None
    billed_cost_unknown: bool = False
    # The part of billed_cost_usd that came from transport-failed attempts (a stream that broke after the
    # request was accepted): already included in billed_cost_usd, kept apart so metrics can say so.
    failed_attempts_cost_usd: float | None = None


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: dict | None
    # Set when the model emitted arguments that failed to parse as JSON.
    # ``raw_arguments`` preserves the original string so the conversation
    # can be replayed back to the model verbatim.
    raw_arguments: str | None = None
    parse_error: str | None = None


@dataclass
class ModelTurn:
    text: str | None
    tool_calls: list[ToolCall] = field(default_factory=list)
    tokens_in: int | None = None
    tokens_out: int | None = None
    cost_usd: float | None = None
    cached_tokens: int | None = None
    # Why the model stopped ("stop", "tool_calls", "length", ...). "length" in
    # particular means the completion hit its max-tokens cap mid-output, so a
    # truncated body is expected rather than a malformed one.
    finish_reason: str | None = None
    # The provider's own assistant content blocks for this turn, when it has a
    # native format that must be replayed verbatim on later turns (Anthropic
    # thinking blocks carry signatures and may not be edited or dropped).
    # Runners copy it onto the assistant message they append; providers that
    # don't need it leave it None.
    provider_content: list[dict] | None = None
    # The call was billed but reported no usage, so its cost can't be known.
    # It must make the run total unknown (accumulate_cost), never count as 0.
    cost_unknown: bool = False
    # Cost of this call's transport-failed attempts (retried after the request was accepted): already
    # included in cost_usd, kept apart so run metrics can report it. None = there were none (or none priceable).
    failed_attempts_cost_usd: float | None = None


def accumulate_cost(total: float | None, unknown: bool, cost: float | None,
                    tokens_in: int | None,
                    tokens_out: int | None,
                    cost_unknown: bool = False) -> tuple[float | None, bool]:
    """Fold one model call's cost into a run total -> (total, unknown).

    A call that reports tokens but no cost (an unpriced model, a usage shape
    the price table can't price, a provider that omitted cost) makes the run
    total UNKNOWN for good: the total becomes None rather than a silently low
    sum of the calls that were priced. A call flagged ``cost_unknown`` (it
    succeeded, so it was billed, but reported no usage) does the same. A call
    with neither tokens nor cost nor that flag reported nothing billable and
    is skipped. Used by every place that sums per-call cost (runners, the
    console live total) so they agree.
    """
    if unknown or cost_unknown:
        return None, True
    if cost is None:
        if tokens_in is not None or tokens_out is not None:
            return None, True
        return total, False
    return (cost if total is None else total + cost), False


class Provider(Protocol):
    async def chat(self, messages: list[dict], tools: list[dict]) -> ModelTurn: ...


_PROVIDER_ATTEMPTS: ContextVar[list[dict] | None] = ContextVar(
    "blenderbench_provider_attempts", default=None)


def record_provider_attempt(record: dict) -> None:
    """Attach a wire attempt to the current task-local logical LLM call."""
    attempts = _PROVIDER_ATTEMPTS.get()
    if attempts is not None:
        attempts.append(record)


def tool_call_record(tool_call: ToolCall) -> dict:
    """Return every model-supplied field retained for a tool call."""
    return {
        "id": tool_call.id,
        "name": tool_call.name,
        "arguments": tool_call.arguments,
        "raw_arguments": tool_call.raw_arguments,
        "parse_error": tool_call.parse_error,
    }


def model_turn_record(turn: ModelTurn) -> dict:
    """Serialize the complete provider-neutral representation of a model turn."""
    record = {
        "text": turn.text,
        "tool_calls": [tool_call_record(tc) for tc in turn.tool_calls],
        "tokens_in": turn.tokens_in,
        "tokens_out": turn.tokens_out,
        "cost_usd": turn.cost_usd,
        "cached_tokens": turn.cached_tokens,
        "finish_reason": turn.finish_reason,
    }
    if turn.provider_content is not None:
        record["provider_content"] = turn.provider_content
    if turn.cost_unknown:
        record["cost_unknown"] = True
    return record


def _redact_record(provider: Provider, record: dict) -> dict:
    """Let a provider remove its configured credentials from the full record."""
    redact = getattr(provider, "redact_transcript_record", None)
    return redact(record) if callable(redact) else record


async def recorded_chat(provider: Provider, messages: list[dict], tools: list[dict],
                        transcript: Any, call_index: int) -> ModelTurn:
    """Call a provider and persist a lossless logical and wire-level record.

    The deep copies are intentional: runners append tool messages and images to
    the live list after each turn. A transcript must describe exactly what this
    call saw, rather than a list mutated by later turns.
    """
    request = {
        "messages": copy.deepcopy(messages),
        "tools": copy.deepcopy(tools),
    }
    started_at = datetime.now(timezone.utc).isoformat()
    started_monotonic = time.monotonic()
    provider_attempts: list[dict] = []
    attempts_token = _PROVIDER_ATTEMPTS.set(provider_attempts)
    try:
        turn = await provider.chat(messages, tools)
    except BaseException as exc:
        _PROVIDER_ATTEMPTS.reset(attempts_token)
        record = _redact_record(provider, {
            "call_index": call_index,
            "provider_type": f"{type(provider).__module__}.{type(provider).__qualname__}",
            "started_at": started_at,
            "finished_at": datetime.now(timezone.utc).isoformat(),
            "duration_s": time.monotonic() - started_monotonic,
            "request": request,
            "provider_attempts": provider_attempts,
            "response": None,
            "error": {
                "type": f"{type(exc).__module__}.{type(exc).__qualname__}",
                "message": str(exc),
                "repr": repr(exc),
            },
        })
        transcript.event("llm_call", **record)
        raise

    _PROVIDER_ATTEMPTS.reset(attempts_token)
    record = _redact_record(provider, {
        "call_index": call_index,
        "provider_type": f"{type(provider).__module__}.{type(provider).__qualname__}",
        "started_at": started_at,
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "duration_s": time.monotonic() - started_monotonic,
        "request": request,
        "provider_attempts": provider_attempts,
        "response": model_turn_record(turn),
        "error": None,
    })
    transcript.event("llm_call", **record)
    return turn
