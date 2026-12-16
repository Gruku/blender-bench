# User intent: runs recorded before their model had a price must be re-priceable
# from transcript usage, matching what the live run would have recorded.
import json

from blenderbench.reprice import reprice_run


def _attempt(kind, body):
    return {"provider": "x", "response": {"body_kind": kind, "body": json.dumps(body)}}


def _run(tmp_path, route, model, attempts, cost=None, tokens_in=100):
    run = tmp_path / "r"
    run.mkdir()
    (run / "metrics.json").write_text(json.dumps({
        "run_id": "r", "provider_route": route, "model": model,
        "cost_usd": cost, "tokens_in": tokens_in}), encoding="utf-8")
    lines = [json.dumps({"type": "llm_call", "provider_attempts": [a]}) for a in attempts]
    (run / "transcript.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return run


def _anthropic_usage(inp, out, read=0, write=0):
    return {"usage": {"input_tokens": inp, "output_tokens": out,
                      "cache_read_input_tokens": read,
                      "cache_creation_input_tokens": write,
                      "service_tier": "standard"}}


def test_reprices_anthropic_from_usage_and_writes_metrics(tmp_path):
    # Opus 5.5: $4 in / $20 out per MTok.
    run = _run(tmp_path, "anthropic", "anthropic/claude-opus-5.5", [
        _attempt("assembled_message", _anthropic_usage(1_000_000, 0)),
        _attempt("error", {"error": "overloaded"}),
        _attempt("assembled_message", _anthropic_usage(0, 100_000)),
    ])
    result = reprice_run(run)
    assert result.calls == 2
    assert abs(result.cost_usd - 6.0) < 1e-9
    metrics = json.loads((run / "metrics.json").read_text(encoding="utf-8"))
    assert abs(metrics["cost_usd"] - 6.0) < 1e-9
    assert "cost_repriced_at" in metrics


def test_reprices_openai(tmp_path):
    # GPT-6.2 Sol short-context card: $2 in / $10 out per MTok.
    run = _run(tmp_path, "openai", "openai/gpt-6.2-sol", [
        _attempt("assembled_response", {"service_tier": "default", "usage": {
            "input_tokens": 200_000, "output_tokens": 100_000,
            "input_tokens_details": {"cached_tokens": 0}}}),
    ])
    assert abs(reprice_run(run, write=False).cost_usd - 1.4) < 1e-9


def test_unpriced_model_stays_unknown(tmp_path):
    run = _run(tmp_path, "anthropic", "anthropic/claude-unknown-9", [
        _attempt("assembled_message", _anthropic_usage(10, 10))])
    result = reprice_run(run)
    assert result.cost_usd is None
    assert json.loads((run / "metrics.json").read_text(encoding="utf-8"))["cost_usd"] is None


def test_google_route_is_reported_not_guessed(tmp_path):
    run = _run(tmp_path, "google", "google/gemini-4-carbon", [])
    assert "not supported" in reprice_run(run).note


def test_already_priced_run_is_left_alone(tmp_path):
    run = _run(tmp_path, "anthropic", "anthropic/claude-opus-5.5", [], cost=1.25)
    assert reprice_run(run).note == "already priced"
