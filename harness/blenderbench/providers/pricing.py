# User intent: put a dollar figure on direct-vendor runs (the Anthropic, OpenAI and
# Google APIs return usage, not cost) so they compare with OpenRouter-billed
# runs — and never report a made-up figure: an unpriceable call yields None,
# never 0.
"""Direct-route price tables and per-call cost: the Anthropic Messages API
(first section), the OpenAI Responses API (second section) and Google Gemini
(third section).

CONVENTION: every rate below is **USD per 1,000,000 tokens (per MTok)**.
cost_usd = sum(tokens_in_bucket * rate_for_bucket) / 1_000_000

Source for every row: Anthropic pricing page, "Model pricing" table,
https://platform.claude.com/docs/en/about-claude/pricing (fetched 2026-10-08).
Columns map 1:1: Base input tokens -> input, 5m cache writes -> cache_write_5m,
1h cache writes -> cache_write_1h, Cache hits and refreshes -> cache_read,
Output tokens -> output.

Buckets in an Anthropic ``usage`` object are disjoint:
  input_tokens                 uncached input only (NOT the prompt total)
  cache_creation_input_tokens  input written to cache (split by TTL in
                               ``cache_creation.ephemeral_{5m,1h}_input_tokens``)
  cache_read_input_tokens      input served from cache
  output_tokens                output, thinking included

Claude Haiku 5.5 has two rate cards chosen per request by prompt length:
over 100,000 prompt tokens -- counting uncached input, cache writes AND cache
reads -- the whole request bills at the long-prompt card (pricing page, "Long
context pricing", fetched 2026-11-12).

Deliberately NOT priced (-> None): models missing from the table; any
``service_tier`` other than standard (batch/priority bill differently). Fast
mode is never requested.
"""

from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal

_PER_MTOK = Decimal(1_000_000)

# US-only inference (`inference_geo: "us"`) bills 1.1x every token category,
# and only "Claude 4.6 and later models" support it (pricing page, "Data
# residency pricing"); earlier models "always use standard pricing". The
# harness never requests it, but a workspace default could apply it and usage
# reports it. Every other reported value ("global", "not_available", ...) is
# standard price.
_US_GEO_MULTIPLIER = Decimal("1.1")
_INFERENCE_GEO_MODELS = frozenset({
    "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5",
    "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5",
    "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6",
    "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6", "claude-haiku-5-5",
})
_STANDARD_TIERS = (None, "standard")


@dataclass(frozen=True)
class AnthropicPrice:
    """USD per 1,000,000 tokens, per usage bucket."""
    input: Decimal
    cache_write_5m: Decimal
    cache_write_1h: Decimal
    cache_read: Decimal
    output: Decimal


def _p(input, cache_write_5m, cache_write_1h, cache_read, output) -> AnthropicPrice:
    return AnthropicPrice(*(Decimal(v) for v in (input, cache_write_5m,
                                                  cache_write_1h, cache_read, output)))


# Keyed by Anthropic API model id (the `anthropic/` prefix stripped, dots ->
# dashes; see anthropic.api_model_id). USD per MTok:
#        input   5m write  1h write  cache read  output
ANTHROPIC_PRICES_USD_PER_MTOK: dict[str, AnthropicPrice] = {
    "claude-fable-5-2":  _p("8",    "10",     "16",   "0.20", "40"),
    "claude-fable-5-1":  _p("10",   "12.50",  "20",   "0.25", "50"),
    "claude-fable-5":    _p("10",   "12.50",  "20",   "1",    "50"),
    "claude-opus-5-6":   _p("4",    "5",      "8",    "0.20", "20"),  # fetched 2026-12-21
    "claude-opus-5-5":   _p("4",    "5",      "8",    "0.20", "20"),
    "claude-opus-5":     _p("5",    "6.25",   "10",   "0.50", "25"),
    "claude-opus-4-8":   _p("5",    "6.25",   "10",   "0.50", "25"),
    "claude-opus-4-7":   _p("5",    "6.25",   "10",   "0.50", "25"),
    "claude-opus-4-6":   _p("5",    "6.25",   "10",   "0.50", "25"),
    "claude-sonnet-5-6": _p("2",    "2.50",   "4",    "0.10", "10"),  # fetched 2026-12-21
    "claude-sonnet-5-5": _p("2",    "2.50",   "4",    "0.10", "10"),
    "claude-sonnet-5":   _p("2",    "2.50",   "4",    "0.20", "10"),
    "claude-sonnet-4-6": _p("3",    "3.75",   "6",    "0.30", "15"),
    "claude-haiku-5-5":  _p("0.10", "0.125",  "0.20", "0.01", "0.50"),  # prompt <= 100K
    "claude-haiku-4-5":  _p("1",    "1.25",   "2",    "0.10", "5"),
}

# Models whose rate card switches on prompt length: id -> (threshold, card
# for prompts strictly over the threshold). Prompt length = input + cache
# writes + cache reads of the one request.
LONG_PROMPT_PRICES_USD_PER_MTOK: dict[str, tuple[int, AnthropicPrice]] = {
    "claude-haiku-5-5": (100_000, _p("0.50", "0.625", "1", "0.05", "2.50")),
}


def has_anthropic_price(api_model_id: str) -> bool:
    return api_model_id in ANTHROPIC_PRICES_USD_PER_MTOK


def _count(value) -> int | None:
    """A token count as a non-negative int; None if absent or nonsensical."""
    if value is None or isinstance(value, bool):
        return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        return None
    return n if n >= 0 and n == value else None


def anthropic_cost_usd(api_model_id: str, usage: dict | None) -> float | None:
    """USD cost of one Messages API call from its ``usage`` dict, or None.

    None means "unknown", never "free": an unpriced model, a missing or
    malformed input/output count, or a billing modifier the table does not
    model. Absent cache fields mean the call used no cache (the API omits or
    nulls them then), so they count as 0.
    """
    price = ANTHROPIC_PRICES_USD_PER_MTOK.get(api_model_id)
    if price is None or not isinstance(usage, dict):
        return None
    if usage.get("service_tier") not in _STANDARD_TIERS:
        return None
    geo = (_US_GEO_MULTIPLIER
           if usage.get("inference_geo") == "us" and api_model_id in _INFERENCE_GEO_MODELS
           else Decimal("1"))

    input_tokens = _count(usage.get("input_tokens"))
    output_tokens = _count(usage.get("output_tokens"))
    if input_tokens is None or output_tokens is None:
        return None
    cache_read = _count(usage.get("cache_read_input_tokens") or 0)
    cache_write_total = _count(usage.get("cache_creation_input_tokens") or 0)
    if cache_read is None or cache_write_total is None:
        return None

    # Split writes by TTL when the API reports the split; the harness only
    # ever asks for the default 5-minute TTL, so an unsplit total is 5m.
    breakdown = usage.get("cache_creation") or {}
    write_1h = _count(breakdown.get("ephemeral_1h_input_tokens") or 0)
    if write_1h is None or write_1h > cache_write_total:
        return None
    write_5m = cache_write_total - write_1h

    long_card = LONG_PROMPT_PRICES_USD_PER_MTOK.get(api_model_id)
    if long_card and input_tokens + cache_write_total + cache_read > long_card[0]:
        price = long_card[1]

    usd = (Decimal(input_tokens) * price.input
           + Decimal(write_5m) * price.cache_write_5m
           + Decimal(write_1h) * price.cache_write_1h
           + Decimal(cache_read) * price.cache_read
           + Decimal(output_tokens) * price.output) / _PER_MTOK
    return float(usd * geo)


# =============================================================================
# OpenAI Responses API
# =============================================================================
#
# Same convention: USD per 1,000,000 tokens (per MTok).
#
# Source for every row: OpenAI API pricing page, "Flagship models" ->
# Standard tab (short- and long-context columns),
# https://developers.openai.com/api/docs/pricing (fetched 2026-11-12; the
# Markdown twin at the same URL + ".md" carries both columns). Columns map
# 1:1: Input -> input, Cached input -> cached_input, 30m write -> write_30m,
# 12h write -> write_12h, Output -> output. A "-" on the page is None here.
#
# Usage accounting (prompt-caching guide, "Monitor cache performance",
# https://developers.openai.com/api/docs/guides/prompt-caching, fetched
# 2026-11-12): ``input_tokens`` is the WHOLE prompt.
# ``input_tokens_details.cached_tokens`` (billed reads) and
# ``input_tokens_details.cache_write_tokens`` (split into
# ``cache_write_tokens_details.ttl_30m_tokens`` / ``ttl_12h_tokens``) are
# disjoint SUBSETS of it; the rest is ordinary input. Each token bills once,
# at exactly one of those rates. ``output_tokens`` already includes
# ``output_tokens_details.reasoning_tokens``: reasoning bills as output and is
# never added a second time.
#
# Long context: "Short context: <=272K input tokens. Long context: >272K
# input tokens"; the whole request bills at the long card (model pages:
# "priced at 2x input and cache rates and 1.5x output for the full request").
# OUR READING, not defined on the page: the threshold is compared with
# ``usage.input_tokens``, which already counts cached reads and cache writes,
# so cached input counts toward the 272K. Same rule as Haiku 5.5's 100K
# threshold above (prompt = uncached + cache writes + cache reads).
#
# Deliberately NOT priced (-> None): models missing from the table; any
# service tier but standard ("default"); cached reads on a model with no
# cached-input rate. Regional (data-residency) endpoints add 10% for models
# released on/after 2026-03-05, but the provider pins api.openai.com, so that
# uplift never applies.
#
# GPT-5.6 Sol's listed rate is promotional "until November 30, 2026" per the
# page: re-fetch and update its rows after that date (see the row comment).


@dataclass(frozen=True)
class OpenAIPrice:
    """USD per 1,000,000 tokens, per usage bucket. A None rate is a "-" on
    the page: no cached reads, or cache writes at no extra charge."""
    input: Decimal
    cached_input: Decimal | None
    output: Decimal
    write_30m: Decimal | None = None
    write_12h: Decimal | None = None


def _o(input, output, cached_input, write_30m=None, write_12h=None) -> OpenAIPrice:
    def d(v):
        return None if v is None else Decimal(v)
    return OpenAIPrice(input=Decimal(input), cached_input=d(cached_input),
                       output=Decimal(output), write_30m=d(write_30m),
                       write_12h=d(write_12h))


# Keyed by OpenAI API model id (see openai.api_model_id). Short-context card,
# columns in the pricing page's order:
#                     input    output    cached   30m write  12h write
OPENAI_PRICES_USD_PER_MTOK: dict[str, OpenAIPrice] = {
    "gpt-6.3-astra": _o("8.00",  "40.00",  "0.40",  "10.00", "20.00"),
    # GPT-6.2 rows fetched 2026-11-17 (Standard tier; no standard-tier promo).
    "gpt-6.2-astra": _o("8.00",  "40.00",  "0.40",  "10.00", "20.00"),
    "gpt-6.2-sol":   _o("2.00",  "10.00",  "0.10",  "2.50",  "5.00"),
    "gpt-6-astra":   _o("10.00", "50.00",  "1.00",  "12.50", "25.00"),
    "gpt-6.1-sol":   _o("2.00",  "10.00",  "0.10",  "2.50",  "5.00"),
    "gpt-6.1-terra": _o("1.00",  "5.00",   "0.05",  "1.25",  "2.50"),
    "gpt-6-luna":    _o("0.10",  "0.50",   "0.01",  "0.125", "0.25"),
    "gpt-6-sol":     _o("2.00",  "10.00",  "0.20",  "2.50",  "5.00"),
    # PROMO, fetched 2026-11-12: "GPT-5.6 Sol's promotional pricing is
    # available until November 30, 2026". This row CHANGES after 2026-11-30
    # and must be updated then. The page lists no post-promo price; its
    # model page calls $4/$20 "a 20% reduction in input pricing and a 33%
    # reduction in output pricing", i.e. $5 in / $30 out before the promo
    # (what OpenRouter billed for July 2026 runs) -- likely, not confirmed,
    # the post-promo rate.
    "gpt-5.6-sol":   _o("4.00",  "20.00",  "0.40",  "5.00",  "10.00"),
    "gpt-5.6-terra": _o("2.00",  "12.00",  "0.20",  "2.50",  "5.00"),
    "gpt-5.6-luna":  _o("0.20",  "1.20",   "0.02",  "0.25",  "0.50"),
    "gpt-5.5":       _o("5.00",  "30.00",  "0.50"),
    "gpt-5.5-pro":   _o("30.00", "180.00", None),
    "gpt-5.4":       _o("2.50",  "15.00",  "0.25"),
    "gpt-5.4-pro":   _o("30.00", "180.00", None),
    # Single-card models (the page lists no long-context column for them).
    "gpt-5.4-mini":  _o("0.75",  "4.50",   "0.075"),
    "gpt-5.4-nano":  _o("0.20",  "1.25",   "0.02"),
    "gpt-5.2":       _o("1.75",  "14.00",  "0.175"),
    "gpt-5.2-pro":   _o("21.00", "168.00", None),
    "gpt-5.1":       _o("1.25",  "10.00",  "0.125"),
    "gpt-5":         _o("1.25",  "10.00",  "0.125"),
    "gpt-5-mini":    _o("0.25",  "2.00",   "0.025"),
    "gpt-5-nano":    _o("0.05",  "0.40",   "0.005"),
    "gpt-5-pro":     _o("15.00", "120.00", None),
    "gpt-4.1":       _o("2.00",  "8.00",   "0.50"),
    "gpt-4.1-mini":  _o("0.40",  "1.60",   "0.10"),
    "gpt-4o":        _o("2.50",  "10.00",  "1.25"),
    "gpt-4o-mini":   _o("0.15",  "0.60",   "0.075"),
    "o3-pro":        _o("20.00", "80.00",  None),
    "o3":            _o("2.00",  "8.00",   "0.50"),
}

# A request with more input tokens than this bills entirely at the long card.
OPENAI_LONG_CONTEXT_THRESHOLD = 272_000
OPENAI_LONG_CONTEXT_PRICES_USD_PER_MTOK: dict[str, OpenAIPrice] = {
    "gpt-6.3-astra": _o("16.00", "60.00",  "0.80",  "20.00", "40.00"),
    "gpt-6.2-astra": _o("16.00", "60.00",  "0.80",  "20.00", "40.00"),
    "gpt-6.2-sol":   _o("4.00",  "15.00",  "0.20",  "5.00",  "10.00"),
    "gpt-6-astra":   _o("20.00", "75.00",  "2.00",  "25.00", "50.00"),
    "gpt-6.1-sol":   _o("4.00",  "15.00",  "0.20",  "5.00",  "10.00"),
    "gpt-6.1-terra": _o("2.00",  "7.50",   "0.10",  "2.50",  "5.00"),
    "gpt-6-luna":    _o("0.20",  "0.75",   "0.02",  "0.25",  "0.50"),
    "gpt-6-sol":     _o("4.00",  "15.00",  "0.40",  "5.00",  "10.00"),
    "gpt-5.6-sol":   _o("8.00",  "30.00",  "0.80",  "10.00", "20.00"),
    "gpt-5.6-terra": _o("4.00",  "18.00",  "0.40",  "5.00",  "10.00"),
    "gpt-5.6-luna":  _o("0.40",  "1.80",   "0.04",  "0.50",  "1.00"),
    "gpt-5.5":       _o("10.00", "45.00",  "1.00"),
    "gpt-5.5-pro":   _o("60.00", "270.00", None),
    "gpt-5.4":       _o("5.00",  "22.50",  "0.50"),
    "gpt-5.4-pro":   _o("60.00", "270.00", None),
}

# Response ``service_tier`` values billed at the Standard card. A response
# reports the tier that actually served it; "auto" is only a request value.
_OPENAI_STANDARD_TIERS = (None, "default")


def has_openai_price(api_model_id: str) -> bool:
    return api_model_id in OPENAI_PRICES_USD_PER_MTOK


def openai_cost_usd(api_model_id: str, usage: dict | None,
                    service_tier: str | None = None) -> float | None:
    """USD cost of one Responses API call from its ``usage`` dict, or None.

    None means "unknown", never "free": an unpriced model, a non-standard
    service tier, a missing or inconsistent count, or cached reads on a model
    with no cached-input rate.
    """
    price = OPENAI_PRICES_USD_PER_MTOK.get(api_model_id)
    if price is None or not isinstance(usage, dict):
        return None
    if service_tier not in _OPENAI_STANDARD_TIERS:
        return None

    input_tokens = _count(usage.get("input_tokens"))
    output_tokens = _count(usage.get("output_tokens"))
    if input_tokens is None or output_tokens is None:
        return None
    details = usage.get("input_tokens_details") or {}
    if not isinstance(details, dict):
        return None
    cached = _count(details.get("cached_tokens") or 0)
    written = _count(details.get("cache_write_tokens") or 0)
    if cached is None or written is None:
        return None
    split = details.get("cache_write_tokens_details") or {}
    if not isinstance(split, dict):
        return None
    write_12h = _count(split.get("ttl_12h_tokens") or 0)
    if write_12h is None or write_12h > written:
        return None
    # An unsplit total is the default 30-minute lifetime (the harness never
    # asks for 12h).
    write_30m = written - write_12h
    ordinary = input_tokens - cached - written
    if ordinary < 0:
        return None

    if input_tokens > OPENAI_LONG_CONTEXT_THRESHOLD:
        price = OPENAI_LONG_CONTEXT_PRICES_USD_PER_MTOK.get(api_model_id, price)
    if cached and price.cached_input is None:
        return None

    # A model with no write rate has "no additional cache-write charge": its
    # written tokens bill as ordinary input.
    def write_rate(rate):
        return price.input if rate is None else rate

    usd = (Decimal(ordinary) * price.input
           + Decimal(cached) * (price.cached_input or Decimal(0))
           + Decimal(write_30m) * write_rate(price.write_30m)
           + Decimal(write_12h) * write_rate(price.write_12h)
           + Decimal(output_tokens) * price.output) / _PER_MTOK
    return float(usd)


# =============================================================================
# Google Gemini (Gemini Developer API and Vertex AI)
# =============================================================================
#
# Same convention: USD per 1,000,000 tokens (per MTok).
#
# Sources (fetched 2026-11-15):
# - Gemini API: https://ai.google.dev/gemini-api/docs/pricing , "Standard"
#   tab, "Paid Tier" column of each model (Input price / Output price
#   (including thinking tokens) / Context caching price). Gemini 4 rows also
#   on https://ai.google.dev/gemini-api/docs/latest-model .
# - Vertex AI: https://docs.cloud.google.com/vertex-ai/generative-ai/pricing ,
#   "Standard" tables: the Global rows equal the Gemini API card for every
#   model below; Non-global rows are exactly 1.1x (GA models only -- the
#   preview models list Global only, so they are left unpriced there).
#
# Dated cards: several models are on introductory pricing that changes on a
# fixed date ("$2.00 through November 30, 2026. $4.00 starting December 1,
# 2026."). Each model has a tuple of (first day the card applies, card); a
# call is priced with the card in force on its UTC date. OUR READING: the
# pages give dates without a time zone; UTC is used.
#
# Usage accounting (``usage_metadata``; the API omits zero counts, so an
# absent bucket is 0):
#   prompt_token_count          the WHOLE prompt, text and images alike
#   cached_content_token_count  the part of the prompt served from the
#                               implicit cache -- a SUBSET of the prompt
#   tool_use_prompt_token_count prompt tokens of built-in tools (billed as
#                               input; the harness uses none, so normally 0)
#   candidates_token_count      visible output
#   thoughts_token_count        thinking -- billed at the OUTPUT rate ("Output
#                               price (including thinking tokens)"), NOT
#                               included in candidates_token_count
# cost = (prompt - cached + tool_use) * input + cached * cached_input
#        + (candidates + thoughts) * output
#
# Long context: Gemini 3.1 Pro Preview bills a request whose prompt is over
# 200K tokens entirely at its long card ("If a query input context is longer
# than 200K tokens, all tokens (input and output) are charged at long context
# rates" -- Vertex page). The Gemini 4 and Flash models list one card.
#
# Deliberately NOT priced (-> None): models missing from the table; Vertex AI
# traffic billed as Provisioned Throughput (``traffic_type`` other than
# on-demand); Vertex AI non-global endpoints for preview models; Vertex AI
# multi-region endpoints (us, eu: no stated rate); any prompt
# carrying audio (priced differently on several models, never sent by the
# harness); a cached count larger than the prompt. Context-cache storage
# (per token-hour) applies to explicit caching only, which the harness never
# uses. Vertex AI's Gemini 4 Hydrogen "cache write" rate is "effective January
# 12, 2027" and covers explicit caches too; not modelled.
#
# Vertex AI's Gemini 4 Carbon/Argon introductory rate is "provided through
# 50% credits back on net spend": the invoice may show the full rate with a
# credit. The figures here are the effective rates the page lists.


@dataclass(frozen=True)
class GooglePrice:
    """USD per 1,000,000 tokens, per usage bucket (implicit caching only:
    reads have a rate, there are no write charges)."""
    input: Decimal
    output: Decimal
    cached_input: Decimal


def _g(input, output, cached_input) -> GooglePrice:
    return GooglePrice(Decimal(input), Decimal(output), Decimal(cached_input))


# Introductory periods end on these dates (first day of the standard card).
_GEMINI_4_STANDARD_FROM = date(2026, 12, 1)
_GEMINI_FLASH_STANDARD_FROM = date(2027, 1, 1)

# Keyed by Gemini API model id (see gemini.api_model_id); each entry is
# ((first day, card), ...) oldest first, None = since launch. Short-prompt
# cards, columns as on the pricing page:
#                                   input    output   cached input
GOOGLE_RATE_CARDS: dict[str, tuple[tuple[date | None, GooglePrice], ...]] = {
    "gemini-4-carbon": (
        (None,                        _g("2.00", "10.00", "0.10")),
        (_GEMINI_4_STANDARD_FROM,     _g("4.00", "20.00", "0.20"))),
    "gemini-4-argon": (
        (None,                        _g("2.00", "10.00", "0.10")),
        (_GEMINI_4_STANDARD_FROM,     _g("4.00", "20.00", "0.20"))),
    # Neon (fetched 2026-11-21, Gemini API pricing page + "What's new in Gemini 4
    # Neon"): flat across the whole 1M window, no introductory card.
    "gemini-4-neon": (
        (None,                        _g("3.00", "15.00", "0.15")),),
    "gemini-4-hydrogen": (
        (None,                        _g("1.50", "7.50",  "0.075")),),
    "gemini-3.8-flash": (
        (None,                        _g("0.75", "3.75",  "0.075")),
        (_GEMINI_FLASH_STANDARD_FROM, _g("1.50", "7.50",  "0.15"))),
    "gemini-3.6-flash": (
        (None,                        _g("0.75", "3.75",  "0.075")),
        (_GEMINI_FLASH_STANDARD_FROM, _g("1.50", "7.50",  "0.15"))),
    "gemini-3.5-flash-lite": (
        (None,                        _g("0.30", "2.50",  "0.03")),),
    "gemini-3.1-flash-lite": (
        (None,                        _g("0.25", "1.50",  "0.025")),),
    "gemini-3.1-pro-preview": (
        (None,                        _g("2.00", "12.00", "0.20")),),
    "gemini-3-flash-preview": (
        (None,                        _g("0.50", "3.00",  "0.05")),),
}

# id -> (threshold in prompt tokens, card for prompts strictly over it).
GOOGLE_LONG_CONTEXT_PRICES_USD_PER_MTOK: dict[str, tuple[int, GooglePrice]] = {
    "gemini-3.1-pro-preview": (200_000, _g("4.00", "18.00", "0.40")),
}

# Preview models: Vertex AI lists them on the global endpoint only.
_GOOGLE_PREVIEW_MODELS = frozenset({"gemini-3.1-pro-preview", "gemini-3-flash-preview"})
# Vertex AI multi-region endpoints (us, eu): the pricing page states no rate
# for them, so their calls are left unpriced (None).
_VERTEX_MULTI_REGIONS = frozenset({"us", "eu"})
# Models whose Vertex AI rate is unverified (only the Gemini API card is): their
# Vertex calls stay unpriced rather than assume the two cards match.
_GOOGLE_VERTEX_UNVERIFIED = frozenset({"gemini-4-neon"})
# Vertex AI non-global (regional) endpoints bill GA Gemini 3+ models at 1.1x.
_VERTEX_REGIONAL_MULTIPLIER = Decimal("1.1")

# Vertex AI ``usage_metadata.traffic_type`` values billed at the list card
# (the Gemini API reports none).
_GOOGLE_ON_DEMAND_TRAFFIC = (None, "ON_DEMAND", "TRAFFIC_TYPE_UNSPECIFIED")


def _utc_today() -> date:
    return datetime.now(timezone.utc).date()


def google_price(api_model_id: str, on: date | None = None) -> GooglePrice | None:
    """The short-prompt card in force for ``api_model_id`` on ``on`` (UTC
    today by default), or None for an unpriced model."""
    cards = GOOGLE_RATE_CARDS.get(api_model_id)
    if not cards:
        return None
    on = _utc_today() if on is None else on
    current = None
    for start, card in cards:
        if start is None or start <= on:
            current = card
    return current


def has_google_price(api_model_id: str) -> bool:
    return api_model_id in GOOGLE_RATE_CARDS


def google_cost_usd(api_model_id: str, usage: dict | None,
                    backend: str | None = None, location: str | None = None,
                    on: date | None = None) -> float | None:
    """USD cost of one generate_content call from its ``usage_metadata``
    (snake_case, as the SDK dumps it), or None.

    None means "unknown", never "free": an unpriced model, provisioned
    throughput, a preview model on a regional Vertex AI endpoint, audio in
    the prompt, or a missing/inconsistent count. ``backend`` "vertex" with a
    ``location`` other than "global" applies the regional 1.1x; ``on`` is the
    call's UTC date (default today) and picks the dated card.
    """
    price = google_price(api_model_id, on)
    if price is None or not isinstance(usage, dict):
        return None
    if usage.get("traffic_type") not in _GOOGLE_ON_DEMAND_TRAFFIC:
        return None
    if backend == "vertex" and api_model_id in _GOOGLE_VERTEX_UNVERIFIED:
        return None
    regional = backend == "vertex" and (location or "global") != "global"
    if regional and (api_model_id in _GOOGLE_PREVIEW_MODELS
                     or location in _VERTEX_MULTI_REGIONS):
        return None
    prompt = _count(usage.get("prompt_token_count"))
    if prompt is None:
        return None
    counts = [_count(usage.get(name) or 0) for name in (
        "cached_content_token_count", "tool_use_prompt_token_count",
        "candidates_token_count", "thoughts_token_count")]
    if any(c is None for c in counts):
        return None
    cached, tool_use, candidates, thoughts = counts
    if cached > prompt:
        return None
    for details_key in ("prompt_tokens_details", "cache_tokens_details",
                        "tool_use_prompt_tokens_details"):
        details = usage.get(details_key) or []
        if not isinstance(details, list):
            return None
        if any(isinstance(d, dict) and d.get("modality") == "AUDIO"
               and (d.get("token_count") or 0) for d in details):
            return None

    long_card = GOOGLE_LONG_CONTEXT_PRICES_USD_PER_MTOK.get(api_model_id)
    if long_card and prompt > long_card[0]:
        price = long_card[1]
    usd = (Decimal(prompt - cached + tool_use) * price.input
           + Decimal(cached) * price.cached_input
           + Decimal(candidates + thoughts) * price.output) / _PER_MTOK
    if regional:
        usd *= _VERTEX_REGIONAL_MULTIPLIER
    return float(usd)
