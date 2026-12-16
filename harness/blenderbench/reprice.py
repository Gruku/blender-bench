# User intent: a run recorded before its model had a price row stays "unpriced"
# forever and the spend panel undercounts; re-price such runs from the usage the
# transcript already holds, with the same price table and run-total rule the
# live run uses, so the total is what it would have been had the price existed.
"""Re-price runs whose metrics.json has no cost, from transcript usage.

Every llm_call record keeps each provider attempt's assembled response body,
including the provider's own ``usage``. Anthropic and OpenAI calls are priced
here from that usage alone; Google pricing also depends on backend, location
and date, so google-routed runs are reported as unsupported rather than
guessed.
"""
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from .artifacts import write_metrics
from .providers import anthropic as anthropic_provider
from .providers import openai as openai_provider
from .providers.base import accumulate_cost
from .providers.pricing import anthropic_cost_usd, openai_cost_usd

_ASSEMBLED = {"anthropic": "assembled_message", "openai": "assembled_response"}


@dataclass
class RepriceResult:
    run_id: str
    cost_usd: float | None
    calls: int
    note: str | None = None


def _call_cost(route: str, api_model: str, attempt: dict):
    """(cost, tokens_in, tokens_out, unknown) for one successful attempt."""
    body = json.loads(attempt["response"]["body"])
    usage = body.get("usage")
    if not isinstance(usage, dict):
        return None, None, None, True
    if route == "anthropic":
        cost = anthropic_cost_usd(api_model, usage)
        tokens_in, tokens_out = usage.get("input_tokens"), usage.get("output_tokens")
    else:
        cost = openai_cost_usd(api_model, usage, body.get("service_tier"))
        tokens_in, tokens_out = usage.get("input_tokens"), usage.get("output_tokens")
    return cost, tokens_in, tokens_out, False


def reprice_run(run_path: Path, write: bool = True) -> RepriceResult:
    run_path = Path(run_path)
    metrics_path = run_path / "metrics.json"
    metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
    run_id = metrics.get("run_id", run_path.name)
    if metrics.get("cost_usd") is not None:
        return RepriceResult(run_id, metrics["cost_usd"], 0, "already priced")
    route = metrics.get("provider_route")
    if route not in _ASSEMBLED:
        return RepriceResult(run_id, None, 0, f"route {route!r} not supported")
    model = str(metrics.get("model") or "")
    api_model = (anthropic_provider.api_model_id(model) if route == "anthropic"
                 else openai_provider.api_model_id(model))
    transcript = run_path / "transcript.jsonl"
    if not transcript.is_file():
        return RepriceResult(run_id, None, 0, "transcript.jsonl missing")

    total, unknown, calls = None, False, 0
    for line in transcript.open(encoding="utf-8"):
        if '"llm_call"' not in line:
            continue
        record = json.loads(line)
        if record.get("type") != "llm_call":
            continue
        for attempt in record.get("provider_attempts") or []:
            response = attempt.get("response") or {}
            kind = response.get("body_kind")
            if kind == _ASSEMBLED[route]:
                cost, t_in, t_out, flag = _call_cost(route, api_model, attempt)
                total, unknown = accumulate_cost(total, unknown, cost, t_in, t_out, flag)
                calls += 1
            elif kind not in (None, "error"):
                # A body shape this module doesn't read could hide billed usage.
                return RepriceResult(run_id, None, calls, f"unreadable attempt body {kind!r}")
    if unknown or total is None:
        reason = "no billed calls" if calls == 0 else "a call is still unpriceable"
        return RepriceResult(run_id, None, calls, reason)
    if write:
        metrics["cost_usd"] = total
        metrics["cost_repriced_at"] = datetime.now(timezone.utc).isoformat()
        write_metrics(metrics_path, metrics)
    return RepriceResult(run_id, total, calls)
