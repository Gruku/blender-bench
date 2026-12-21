# User intent: lock down the money math for direct-Anthropic and direct-OpenAI
# runs — real billed OpenRouter calls are the oracle, and every unpriceable case
# must be None, not 0.
import json
import os
import re
from decimal import Decimal
from pathlib import Path

import pytest
import yaml

from blenderbench.providers.anthropic import api_model_id
from blenderbench.providers.pricing import (
    ANTHROPIC_PRICES_USD_PER_MTOK, anthropic_cost_usd, has_anthropic_price)

CONTESTANTS = Path(__file__).resolve().parents[1] / "contestants.yaml"


def _usage(uncached, read, write, out, **extra):
    return {"input_tokens": uncached, "cache_read_input_tokens": read,
            "cache_creation_input_tokens": write, "output_tokens": out, **extra}


# Oracle: first-call usage + the cost OpenRouter actually billed, copied from
# recorded runs (runs/<dir>/transcript.jsonl, provider_attempts[0] usage).
# OpenRouter's prompt_tokens is the whole prompt, so the uncached remainder is
# prompt - cached - cache_write — exactly Anthropic's `input_tokens`.
BILLED = [
    # model, prompt_tokens, cached, cache_write, completion, billed cost (USD), run
    ("claude-haiku-4-5", 6060, 5584, 466, 333, 0.0028159,
     "camp-lantern__claude-haiku-4.5-think-xhigh__r1__20260715-040030"),
    ("claude-opus-5-5", 8842, 7485, 1353, 6374, 0.135758,
     "ravensthwaite-terminal__claude-opus-5.5-think-medium__r1__20260922-195026"),
    ("claude-opus-5", 8295, 7614, 679, 2828, 0.07876075,
     "cabin-pond__claude-opus-5-think-medium__r1__20260726-030953"),
    ("claude-sonnet-5", 8850, 8431, 417, 2196, 0.0246927,
     "cg-still-life__sonnet-5__r1__20260717-181840"),
    ("claude-fable-5", 8537, 8337, 198, 6343, 0.327982,
     "light-through-glass__claude-fable-5-think-medium__r1__20260716-054540"),
]


@pytest.mark.parametrize("model,prompt,cached,write,out,billed,run", BILLED)
def test_cost_matches_what_openrouter_billed(model, prompt, cached, write, out,
                                             billed, run):
    usage = _usage(prompt - cached - write, cached, write, out)
    assert anthropic_cost_usd(model, usage) == pytest.approx(billed, abs=1e-9)


def _billed_anthropic_calls(runs_dir: Path):
    """(api model id, OpenRouter usage) for every billed anthropic/* call."""
    for transcript in runs_dir.glob("*/transcript.jsonl"):
        with transcript.open("rb") as fh:
            for raw in fh:
                if b'"llm_call"' not in raw[:200]:
                    continue
                try:
                    event = json.loads(raw)
                except ValueError:
                    continue
                for attempt in event.get("provider_attempts") or []:
                    response = attempt.get("response") or {}
                    body = response.get("body")
                    if not body or response.get("status_code") != 200:
                        continue
                    usage = model = None
                    try:
                        obj = json.loads(body)
                        usage, model = obj.get("usage"), obj.get("model")
                    except ValueError:  # SSE: the last data line carrying usage
                        for line in body.splitlines():
                            if line.startswith("data:") and '"usage"' in line:
                                try:
                                    chunk = json.loads(line[5:])
                                except ValueError:
                                    continue
                                if chunk.get("usage"):
                                    usage = chunk["usage"]
                                    model = chunk.get("model") or model
                    if (usage and usage.get("cost") is not None and model
                            and str(model).startswith("anthropic/")):
                        api = re.sub(r"-\d{8}$", "", api_model_id(model.split(":")[0]))
                        yield api, usage


@pytest.mark.skipif(not os.environ.get("BLENDERBENCH_ORACLE_RUNS"),
                    reason="set BLENDERBENCH_ORACLE_RUNS=<runs dir> (slow: scans "
                           "every transcript)")
def test_oracle_replay_matches_every_openrouter_billed_call():
    runs_dir = Path(os.environ["BLENDERBENCH_ORACLE_RUNS"])
    if not runs_dir.is_dir():
        pytest.skip(f"no runs dir at {runs_dir}")
    checked, mismatches = 0, []
    for api, usage in _billed_anthropic_calls(runs_dir):
        details = usage.get("prompt_tokens_details") or {}
        cached = details.get("cached_tokens") or 0
        write = details.get("cache_write_tokens") or 0
        computed = anthropic_cost_usd(api, _usage(
            usage["prompt_tokens"] - cached - write, cached, write,
            usage["completion_tokens"]))
        checked += 1
        if computed is None or abs(computed - usage["cost"]) > max(1e-6, 1e-4 * usage["cost"]):
            mismatches.append((api, usage, computed))
    if checked == 0:
        pytest.skip("no billed anthropic/* calls recorded")
    assert mismatches[:5] == []


def test_hand_worked_example_every_bucket():
    # claude-sonnet-5, USD/MTok: input 2, 5m write 2.50, 1h write 4, read 0.20, out 10
    usage = _usage(1_000_000, 1_000_000, 1_000_000, 1_000_000,
                   cache_creation={"ephemeral_5m_input_tokens": 600_000,
                                   "ephemeral_1h_input_tokens": 400_000})
    expected = 2 + 0.6 * 2.50 + 0.4 * 4 + 0.20 + 10
    assert anthropic_cost_usd("claude-sonnet-5", usage) == pytest.approx(expected)


def test_unsplit_cache_writes_are_priced_at_5m_rate():
    usage = _usage(0, 0, 1_000_000, 0)
    assert anthropic_cost_usd("claude-opus-4-8", usage) == pytest.approx(6.25)


def test_absent_cache_fields_mean_no_cache_not_unknown():
    assert anthropic_cost_usd("claude-opus-4-8", {
        "input_tokens": 1_000_000, "output_tokens": 0,
        "cache_read_input_tokens": None}) == pytest.approx(5)


def test_zero_tokens_cost_zero():
    assert anthropic_cost_usd("claude-opus-4-8", _usage(0, 0, 0, 0)) == 0


@pytest.mark.parametrize("model,usage", [
    ("claude-unknown-9", _usage(10, 0, 0, 10)),                    # unpriced model
    ("claude-opus-4-8", None),                                     # no usage at all
    ("claude-opus-4-8", {"input_tokens": 10}),                     # no output count
    ("claude-opus-4-8", {"output_tokens": 10}),                    # no input count
    ("claude-opus-4-8", _usage(-1, 0, 0, 10)),                     # negative
    ("claude-opus-4-8", _usage("10", 0, 0, 10)),                   # not a number
    ("claude-opus-4-8", _usage(10, 0, 0, 10, service_tier="batch")),
    ("claude-opus-4-8", _usage(10, 0, 0, 10, service_tier="priority")),
    ("claude-opus-4-8", _usage(10, 0, 5, 10,                       # 1h > total
                               cache_creation={"ephemeral_1h_input_tokens": 6})),
])
def test_unpriceable_is_none_never_zero(model, usage):
    assert anthropic_cost_usd(model, usage) is None


def test_us_inference_geo_bills_1_1x_on_geo_capable_models():
    base = anthropic_cost_usd("claude-opus-4-8", _usage(1000, 0, 0, 1000))
    us = anthropic_cost_usd("claude-opus-4-8",
                            _usage(1000, 0, 0, 1000, inference_geo="us"))
    assert us == pytest.approx(base * 1.1)


@pytest.mark.parametrize("model,geo", [
    # Haiku 4.5 predates inference_geo: standard price whatever usage says.
    ("claude-haiku-4-5", "us"),
    ("claude-haiku-4-5", "not_available"),
    ("claude-haiku-4-5", "global"),
    # Any value other than "us" is standard price, never "unknown".
    ("claude-opus-4-8", "not_available"),
    ("claude-opus-4-8", "eu"),
    ("claude-sonnet-5", "global"),
])
def test_other_inference_geo_values_are_standard_price(model, geo):
    base = anthropic_cost_usd(model, _usage(1000, 50, 20, 1000))
    assert base is not None
    assert anthropic_cost_usd(
        model, _usage(1000, 50, 20, 1000, inference_geo=geo,
                      service_tier="standard")) == pytest.approx(base)


def test_standard_tier_and_global_geo_are_standard_price():
    usage = _usage(1000, 0, 0, 1000, service_tier="standard", inference_geo="global")
    assert anthropic_cost_usd("claude-opus-4-8", usage) == pytest.approx(
        (1000 * 5 + 1000 * 25) / 1e6)


def test_every_anthropic_contestant_is_priced():
    raw = yaml.safe_load(CONTESTANTS.read_text(encoding="utf-8"))
    models = {c["model"] for c in raw["contestants"]
              if c["model"].startswith("anthropic/")}
    assert models, "expected anthropic contestants in contestants.yaml"
    missing = sorted(m for m in models if not has_anthropic_price(api_model_id(m)))
    assert missing == []


def test_cache_read_rates_follow_published_multipliers():
    # 0.1x base input except Fable 5.1/5.2 (0.025x) and Opus/Sonnet 5.5/5.6 (0.05x).
    special = {"claude-fable-5-2": "0.025", "claude-fable-5-1": "0.025",
               "claude-opus-5-6": "0.05", "claude-opus-5-5": "0.05",
               "claude-sonnet-5-6": "0.05", "claude-sonnet-5-5": "0.05"}
    for model, price in ANTHROPIC_PRICES_USD_PER_MTOK.items():
        expected = Decimal(special.get(model, "0.1"))
        assert price.cache_read / price.input == expected, model
        assert price.cache_write_5m == price.input * Decimal("1.25"), model
        assert price.cache_write_1h == price.input * 2, model


def test_haiku_5_5_short_prompt_card():
    # 100K prompt exactly is still the short card: 0.10 in, 0.50 out per MTok.
    assert anthropic_cost_usd("claude-haiku-5-5", _usage(100_000, 0, 0, 1_000_000))         == pytest.approx(0.01 + 0.50)


def test_haiku_5_5_long_prompt_card_counts_cache_reads_and_writes():
    # 40K uncached + 50K read + 20K write = 110K > 100K -> whole request at long card.
    usage = _usage(40_000, 50_000, 20_000, 1_000_000)
    expected = (40_000 * 0.50 + 50_000 * 0.05 + 20_000 * 0.625 + 1_000_000 * 2.50) / 1e6
    assert anthropic_cost_usd("claude-haiku-5-5", usage) == pytest.approx(expected)


def test_haiku_5_5_us_geo_multiplier_applies_to_long_card():
    usage = _usage(200_000, 0, 0, 0)
    assert anthropic_cost_usd("claude-haiku-5-5", {**usage, "inference_geo": "us"})         == pytest.approx(200_000 * 0.50 / 1e6 * 1.1)


# =============================================================================
# OpenAI Responses API
# =============================================================================

from blenderbench.providers.openai import api_model_id as openai_api_model_id  # noqa: E402
from blenderbench.providers.pricing import (  # noqa: E402
    OPENAI_LONG_CONTEXT_PRICES_USD_PER_MTOK, OPENAI_PRICES_USD_PER_MTOK,
    has_openai_price, openai_cost_usd)


def _ousage(input_tokens, out, cached=0, write=0, ttl_12h=None, reasoning=0):
    details = {"cached_tokens": cached, "cache_write_tokens": write}
    if ttl_12h is not None:
        details["cache_write_tokens_details"] = {"ttl_30m_tokens": write - ttl_12h,
                                                 "ttl_12h_tokens": ttl_12h}
    return {"input_tokens": input_tokens, "output_tokens": out,
            "input_tokens_details": details,
            "output_tokens_details": {"reasoning_tokens": reasoning}}


# Oracle: OpenRouter-billed openai/* calls from recorded runs, whose prices
# match OpenAI's current list (OpenRouter passes OpenAI rates through). Usage
# translated 1:1: prompt_tokens -> input_tokens, prompt_tokens_details
# cached/cache_write -> input_tokens_details. Older runs billed at earlier
# list prices and are deliberately not used.
OPENAI_BILLED = [
    # model, prompt, cached, cache_write, completion, billed cost (USD), run
    ("gpt-6-astra", 743, 0, 0, 13272, 0.67103,
     "abandoned-village__gpt-6-astra-think-medium__r1__20260905-115211"),
    ("gpt-6-astra", 3519, 0, 3516, 57, 0.04683,
     "cabin-pond__gpt-6-astra-think-medium__r1__20260907-151136"),
    ("gpt-6-luna", 832, 0, 0, 32019, 0.0160927,
     "abandoned-village__gpt-6-luna-think-xhigh__r1__20260922-204045"),
    ("gpt-6-luna", 3999, 3475, 521, 21072, 0.010636175,
     "plaster-bust__gpt-6-luna-think-xhigh__r1__20260923-000040"),
    ("gpt-5.6-luna", 1287, 0, 1284, 5290, 0.0066696,
     "spectral-scanner__gpt-5.6-luna__r1__20260907-161221"),
]


@pytest.mark.parametrize("model,prompt,cached,write,out,billed,run", OPENAI_BILLED)
def test_openai_cost_matches_what_openrouter_billed(model, prompt, cached, write, out,
                                                    billed, run):
    usage = _ousage(prompt, out, cached=cached, write=write)
    assert openai_cost_usd(model, usage, "default") == pytest.approx(billed, abs=1e-9)


def test_openai_hand_worked_example_every_bucket():
    # The prompt-caching guide's own example on gpt-5.6-luna rates
    # (USD/MTok: input 0.20, cached 0.02, 30m write 0.25, 12h write 0.50,
    # output 1.20): 12000 input = 1000 ordinary + 4000 cached + 3000 30m
    # writes + 4000 12h writes; cached and writes are SUBSETS of input.
    usage = _ousage(12_000, 2_000, cached=4_000, write=7_000, ttl_12h=4_000,
                    reasoning=1_500)
    expected = (1000 * 0.20 + 4000 * 0.02 + 3000 * 0.25 + 4000 * 0.50
                + 2000 * 1.20) / 1e6
    assert openai_cost_usd("gpt-5.6-luna", usage) == pytest.approx(expected, abs=1e-12)


def test_openai_reasoning_tokens_are_inside_output_not_added():
    plain = openai_cost_usd("gpt-6-luna", _ousage(1000, 500))
    with_reasoning = openai_cost_usd("gpt-6-luna", _ousage(1000, 500, reasoning=400))
    assert plain == with_reasoning == pytest.approx((1000 * 0.10 + 500 * 0.50) / 1e6)


def test_openai_cached_input_is_not_double_counted():
    # 10K prompt, 9K of it cached: 1K ordinary + 9K cached, never 10K + 9K.
    cost = openai_cost_usd("gpt-6-sol", _ousage(10_000, 0, cached=9_000))
    assert cost == pytest.approx((1000 * 2.00 + 9000 * 0.20) / 1e6)


def test_openai_unsplit_writes_bill_at_30m_rate():
    cost = openai_cost_usd("gpt-6-astra", _ousage(2000, 0, write=2000))
    assert cost == pytest.approx(2000 * 12.50 / 1e6)


def test_openai_writes_on_a_model_without_write_rate_bill_as_input():
    # gpt-5.5 and earlier: "No additional cache-write charge".
    cost = openai_cost_usd("gpt-5.5", _ousage(2000, 0, write=500))
    assert cost == pytest.approx(2000 * 5.00 / 1e6)


def test_openai_long_context_card_bills_the_whole_request():
    at_threshold = openai_cost_usd("gpt-5.6-terra", _ousage(272_000, 1000))
    assert at_threshold == pytest.approx((272_000 * 2.00 + 1000 * 12.00) / 1e6)
    over = openai_cost_usd("gpt-5.6-terra", _ousage(272_001, 1000, cached=100_000))
    assert over == pytest.approx((172_001 * 4.00 + 100_000 * 0.40 + 1000 * 18.00) / 1e6)


def test_openai_long_card_is_2x_input_and_cache_and_1_5x_output_where_published():
    for model, long_card in OPENAI_LONG_CONTEXT_PRICES_USD_PER_MTOK.items():
        short = OPENAI_PRICES_USD_PER_MTOK[model]
        assert long_card.input == 2 * short.input, model
        assert long_card.output == Decimal("1.5") * short.output, model
        if short.cached_input is not None:
            assert long_card.cached_input == 2 * short.cached_input, model


def test_openai_write_rates_follow_published_multipliers():
    # GPT-5.6 and later: 30m write = 1.25x input, 12h write = 2.5x input.
    for model, price in OPENAI_PRICES_USD_PER_MTOK.items():
        if price.write_30m is None:
            continue
        assert price.write_30m == Decimal("1.25") * price.input, model
        assert price.write_12h == Decimal("2.5") * price.input, model


@pytest.mark.parametrize("model,usage,tier", [
    ("gpt-future-9", _ousage(10, 5), "default"),                    # unpriced model
    ("gpt-5.6-luna", _ousage(10, 5), "flex"),                       # non-standard tier
    ("gpt-5.6-luna", _ousage(10, 5), "fast"),
    ("gpt-5.6-luna", _ousage(10, 5), "priority"),
    ("gpt-5.6-luna", None, "default"),                              # no usage
    ("gpt-5.6-luna", {"output_tokens": 5}, "default"),              # missing input
    ("gpt-5.6-luna", {"input_tokens": 10}, "default"),              # missing output
    ("gpt-5.6-luna", _ousage(10, -1), "default"),                   # negative
    ("gpt-5.6-luna", _ousage(10, 5, cached=11), "default"),         # cached > input
    ("gpt-5.6-luna", _ousage(10, 5, cached=6, write=6), "default"), # buckets > input
    ("gpt-5.6-luna", _ousage(10, 5, write=4, ttl_12h=4) | {
        "input_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 2,
                                 "cache_write_tokens_details": {"ttl_12h_tokens": 3}}},
     "default"),                                                     # 12h > total writes
    ("gpt-5.6-luna", {"input_tokens": "10", "output_tokens": 5}, "default"),  # type
    ("gpt-5.5-pro", _ousage(1000, 5, cached=500), "default"),       # no cached rate
])
def test_openai_unpriceable_is_none_never_zero(model, usage, tier):
    assert openai_cost_usd(model, usage, tier) is None


def test_openai_standard_tier_is_priced_and_zero_is_zero():
    assert openai_cost_usd("gpt-5.6-luna", _ousage(10, 5), None) is not None
    assert openai_cost_usd("gpt-5.6-luna", _ousage(10, 5), "default") is not None
    assert openai_cost_usd("gpt-5.6-luna", _ousage(0, 0)) == 0.0


def test_every_openai_contestant_is_priced():
    data = yaml.safe_load(CONTESTANTS.read_text(encoding="utf-8"))
    models = {c["model"] for c in data["contestants"] if c["model"].startswith("openai/")}
    unpriced = sorted(m for m in models if not has_openai_price(openai_api_model_id(m)))
    assert unpriced == []
