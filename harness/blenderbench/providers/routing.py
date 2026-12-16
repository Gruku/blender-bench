# User intent: one place decides which API serves a contestant — `anthropic/*`
# models go straight to the Anthropic Messages API, `openai/*` straight to the
# OpenAI Responses API, `google/*` straight to Google (Gemini API or Vertex
# AI), everything else to OpenRouter — so the CLI, run console, and any other
# caller can never disagree.
"""Provider routing: model prefix -> route -> provider, and route -> key.

There is deliberately no fallback between routes. An ``anthropic/*``,
``openai/*`` or ``google/*`` contestant without its credential fails loudly instead of quietly
running through OpenRouter, because a benchmark run must say exactly which API
produced it (the route is recorded in run metrics as ``provider_route``).

Key lookup (:func:`resolve_route_key`) is the single rule for where a route's
key comes from. Each direct route prefers a bench-only variable
(``BLENDERBENCH_<VENDOR>_API_KEY``) over the vendor's general one, so the
bench can use a different key from the user's other tools; the LAN runner
stores its panel-pasted key in the bench variable so a stray general key on
that machine can never override it.

The Google route has two backends (:func:`resolve_google_credentials`): the
Gemini Developer API with an API key, or Vertex AI with a project/location
and Application Default Credentials. "Configured" for a route therefore means
:func:`route_configured`, not "has a key".
"""

import os
from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal

from .base import Provider

ROUTE_OPENROUTER = "openrouter"
ROUTE_ANTHROPIC = "anthropic"
ROUTE_OPENAI = "openai"
ROUTE_GOOGLE = "google"

ANTHROPIC_BENCH_KEY_ENV = "BLENDERBENCH_ANTHROPIC_API_KEY"
OPENAI_BENCH_KEY_ENV = "BLENDERBENCH_OPENAI_API_KEY"
GOOGLE_BENCH_KEY_ENV = "BLENDERBENCH_GOOGLE_API_KEY"
# Google backend selection (see resolve_google_credentials). Bench-only on
# purpose: the SDK's own GOOGLE_GENAI_USE_VERTEXAI / GOOGLE_CLOUD_PROJECT /
# GOOGLE_CLOUD_LOCATION are never read, so a gcloud setup made for other work
# can never silently move a benchmark run onto a different (billed) backend.
GOOGLE_BACKEND_ENV = "BLENDERBENCH_GOOGLE_BACKEND"
GOOGLE_PROJECT_ENV = "BLENDERBENCH_GOOGLE_CLOUD_PROJECT"
GOOGLE_LOCATION_ENV = "BLENDERBENCH_GOOGLE_CLOUD_LOCATION"
GOOGLE_BACKEND_GEMINI_API = "gemini-api"
GOOGLE_BACKEND_VERTEX = "vertex"
GOOGLE_DEFAULT_LOCATION = "global"

# Env vars each route reads its key from, highest precedence first. An empty
# or whitespace-only value counts as unset.
ROUTE_KEY_ENVS: dict[str, tuple[str, ...]] = {
    ROUTE_OPENROUTER: ("OPENROUTER_API_KEY",),
    ROUTE_ANTHROPIC: (ANTHROPIC_BENCH_KEY_ENV, "ANTHROPIC_API_KEY"),
    ROUTE_OPENAI: (OPENAI_BENCH_KEY_ENV, "OPENAI_API_KEY"),
    # GEMINI_API_KEY before GOOGLE_API_KEY: the latter is often a key for some
    # other Google API on a developer machine.
    ROUTE_GOOGLE: (GOOGLE_BENCH_KEY_ENV, "GEMINI_API_KEY", "GOOGLE_API_KEY"),
}

# Variables that carry or point at a provider credential without being an API
# key. Blender never inherits them (blender/launcher.py::blender_env):
# GOOGLE_APPLICATION_CREDENTIALS names a service-account key file.
CREDENTIAL_POINTER_ENVS: tuple[str, ...] = ("GOOGLE_APPLICATION_CREDENTIALS",)

# Human names for messages and UIs ("<label> API key ...").
ROUTE_LABELS: dict[str, str] = {
    ROUTE_OPENROUTER: "OpenRouter",
    ROUTE_ANTHROPIC: "Anthropic",
    ROUTE_OPENAI: "OpenAI",
    ROUTE_GOOGLE: "Google",
}

# Model prefix -> the vendor API that can serve it directly. A prefixed model
# goes direct only when the vendor API actually has it (see provider_route);
# every other model goes to OpenRouter. The slug/model id stays the
# OpenRouter-style id either way; each provider maps it to its own API id.
DIRECT_ROUTE_PREFIXES: dict[str, str] = {
    "anthropic/": ROUTE_ANTHROPIC,
    "openai/": ROUTE_OPENAI,
    "google/": ROUTE_GOOGLE,
}


def provider_key_env_names() -> frozenset[str]:
    """Every environment variable any route reads its API key from, plus the
    credential pointers (CREDENTIAL_POINTER_ENVS) -- what Blender must never
    inherit."""
    return frozenset(name for names in ROUTE_KEY_ENVS.values() for name in names
                     ) | frozenset(CREDENTIAL_POINTER_ENVS)


def credential_env_names(route: str) -> tuple[str, ...]:
    """Every variable that can satisfy ``route``'s credential, for messages
    and UIs: its key variables, plus the Vertex AI project for Google."""
    names = ROUTE_KEY_ENVS[route]
    if route == ROUTE_GOOGLE:
        names = (*names, GOOGLE_PROJECT_ENV)
    return names


def key_env_label(route: str) -> str:
    """Human-readable name(s) of a route's credential variables, for messages."""
    return " or ".join(credential_env_names(route))


class MissingApiKeyError(RuntimeError):
    """The contestant's route needs a key that is not configured."""

    def __init__(self, route: str, env_vars, model: str):
        self.route = route
        self.env_vars = (env_vars,) if isinstance(env_vars, str) else tuple(env_vars)
        self.env_var = " or ".join(self.env_vars)
        self.model = model
        super().__init__(
            f"{self.env_var} is not set; {model} routes to the {route} API "
            f"(no fallback to another route)")


def _vendor_module(route: str):
    if route == ROUTE_ANTHROPIC:
        from . import anthropic as module
    elif route == ROUTE_OPENAI:
        from . import openai as module
    else:
        from . import gemini as module
    return module


def _vendor_api_model_id(route: str, model: str) -> str:
    return _vendor_module(route).api_model_id(model)


def _vendor_known_ids(route: str) -> frozenset[str]:
    return _vendor_module(route).known_api_model_ids()


def provider_route(model: str) -> str:
    """The API a contestant model is served by. THE routing rule; the console
    and web read its answer (``provider_route`` on contestants, catalog rows
    and run metrics) rather than re-deriving it.

    A vendor-prefixed model goes to that vendor's API only when the vendor
    serves that exact model: no OpenRouter ``:variant`` suffix (``:beta``,
    ``:extended``, ``:thinking`` ...) and an API id the harness knows (its
    model profiles or price table). Everything else -- OpenRouter-only ids
    such as ``openai/gpt-oss-120b`` or ``openai/o4-mini-high`` included --
    stays on OpenRouter. This is a fixed property of the model id, decided
    before any call; a direct call that fails never falls back.
    """
    for prefix, route in DIRECT_ROUTE_PREFIXES.items():
        if model.startswith(prefix):
            if ":" not in model and (
                    _vendor_api_model_id(route, model) in _vendor_known_ids(route)):
                return route
            return ROUTE_OPENROUTER
    return ROUTE_OPENROUTER


def is_direct_route(route: str) -> bool:
    """True for routes whose cost the harness computes from its own price
    table (the vendor reports usage, not dollars)."""
    return route in DIRECT_ROUTE_PREFIXES.values()


def resolve_route_key(route: str, env: Mapping[str, str] | None = None
                      ) -> tuple[str | None, str | None]:
    """(key, name of the env var it came from) for ``route``, or (None, None).

    The first variable in :data:`ROUTE_KEY_ENVS` holding a non-blank value
    wins; the key is returned stripped.
    """
    env = os.environ if env is None else env
    for name in ROUTE_KEY_ENVS[route]:
        value = (env.get(name) or "").strip()
        if value:
            return value, name
    return None, None


@dataclass(frozen=True)
class GoogleCredentials:
    """How the Google route authenticates. ``backend`` is recorded in run
    metrics (``provider_backend``) so a run says which Google API served it."""
    backend: str                   # GOOGLE_BACKEND_GEMINI_API | GOOGLE_BACKEND_VERTEX
    api_key: str | None = None     # Gemini API only
    key_source: str | None = None  # env var the key came from
    project: str | None = None     # Vertex AI only
    location: str | None = None    # Vertex AI only


def _env_value(env: Mapping[str, str], name: str) -> str | None:
    return (env.get(name) or "").strip() or None


def google_backend_choice(env: Mapping[str, str] | None = None) -> str | None:
    """The explicitly requested Google backend, None when unset. An
    unrecognized value is returned as-is (and resolves to no credentials)."""
    env = os.environ if env is None else env
    value = _env_value(env, GOOGLE_BACKEND_ENV)
    return value.lower() if value else None


def resolve_google_credentials(env: Mapping[str, str] | None = None
                               ) -> GoogleCredentials | None:
    """The Google route's credentials, or None when not configured.

    Which backend wins: an explicit ``BLENDERBENCH_GOOGLE_BACKEND``
    (``gemini-api`` | ``vertex``) decides; otherwise a Gemini API key (see
    ROUTE_KEY_ENVS) selects the Gemini API; otherwise a
    ``BLENDERBENCH_GOOGLE_CLOUD_PROJECT`` selects Vertex AI, at
    ``BLENDERBENCH_GOOGLE_CLOUD_LOCATION`` (default ``global``), authenticated
    by Application Default Credentials (``gcloud auth application-default
    login``, or ``GOOGLE_APPLICATION_CREDENTIALS``). A forced backend whose
    own setting is missing, or an unknown backend value, is unconfigured --
    never a quiet switch to the other backend.
    """
    env = os.environ if env is None else env
    choice = google_backend_choice(env)
    key, source = resolve_route_key(ROUTE_GOOGLE, env)
    project = _env_value(env, GOOGLE_PROJECT_ENV)
    if choice is None:
        choice = (GOOGLE_BACKEND_GEMINI_API if key
                  else GOOGLE_BACKEND_VERTEX if project else None)
    if choice == GOOGLE_BACKEND_GEMINI_API and key:
        return GoogleCredentials(GOOGLE_BACKEND_GEMINI_API, api_key=key,
                                 key_source=source)
    if choice == GOOGLE_BACKEND_VERTEX and project:
        return GoogleCredentials(
            GOOGLE_BACKEND_VERTEX, project=project,
            location=_env_value(env, GOOGLE_LOCATION_ENV) or GOOGLE_DEFAULT_LOCATION)
    return None


def missing_credential_envs(route: str, env: Mapping[str, str] | None = None
                            ) -> tuple[str, ...]:
    """What to set to configure ``route`` -- for Google, only the forced
    backend's variable(s) when BLENDERBENCH_GOOGLE_BACKEND picks one."""
    if route == ROUTE_GOOGLE:
        choice = google_backend_choice(env)
        if choice == GOOGLE_BACKEND_GEMINI_API:
            return ROUTE_KEY_ENVS[ROUTE_GOOGLE]
        if choice == GOOGLE_BACKEND_VERTEX:
            return (GOOGLE_PROJECT_ENV,)
        if choice is not None:
            return (f"{GOOGLE_BACKEND_ENV}=gemini-api|vertex (got {choice!r})",)
    return credential_env_names(route)


def route_credential_source(route: str, env: Mapping[str, str] | None = None
                            ) -> str | None:
    """Where ``route``'s credential comes from, for display (never the
    value), or None when the route is not configured."""
    if route == ROUTE_GOOGLE:
        creds = resolve_google_credentials(env)
        if creds is None:
            return None
        if creds.backend == GOOGLE_BACKEND_VERTEX:
            return f"Vertex AI via {GOOGLE_PROJECT_ENV}"
        return creds.key_source
    return resolve_route_key(route, env)[1]


def route_configured(route: str, env: Mapping[str, str] | None = None) -> bool:
    """True when a contestant on ``route`` could be built (credential set)."""
    return route_credential_source(route, env) is not None


@dataclass(frozen=True)
class ListPrice:
    """A direct route's headline rates for one model, USD per MTok (short-
    prompt card where a model has several). For display and checks only:
    per-call cost always comes from the provider's own cost function."""
    input: Decimal
    cache_read: Decimal | None
    output: Decimal
    cache_write: Decimal | None = None


def direct_api_model_id(model: str) -> str | None:
    """The vendor API model id for a direct-route model, else None."""
    route = provider_route(model)
    if route == ROUTE_ANTHROPIC:
        from .anthropic import api_model_id
        return api_model_id(model)
    if route in (ROUTE_OPENAI, ROUTE_GOOGLE):
        return _vendor_api_model_id(route, model)
    return None


def direct_list_price(model: str) -> ListPrice | None:
    """Headline rates the harness will bill a direct-route model at, or None
    (an OpenRouter model, which the provider bills itself, or a direct model
    missing from the price table, whose cost_usd will be null)."""
    from . import pricing
    route = provider_route(model)
    api_id = direct_api_model_id(model)
    if route == ROUTE_ANTHROPIC:
        price = pricing.ANTHROPIC_PRICES_USD_PER_MTOK.get(api_id)
        if price is None:
            return None
        return ListPrice(input=price.input, cache_read=price.cache_read,
                         output=price.output, cache_write=price.cache_write_5m)
    if route == ROUTE_OPENAI:
        price = pricing.OPENAI_PRICES_USD_PER_MTOK.get(api_id)
        if price is None:
            return None
        # A model without a cached-input rate has no cached reads; the
        # 30-minute write is the lifetime the harness ever asks for.
        return ListPrice(input=price.input, cache_read=price.cached_input,
                         output=price.output, cache_write=price.write_30m)
    if route == ROUTE_GOOGLE:
        # The card in force today (several models have dated intro rates).
        price = pricing.google_price(api_id)
        if price is None:
            return None
        # Implicit caching only: cached reads have a rate, writes are free.
        return ListPrice(input=price.input, cache_read=price.cached_input,
                         output=price.output)
    return None


def direct_long_context_price(model: str) -> tuple[int, ListPrice] | None:
    """(threshold, card) when a direct-route model bills a whole request at a
    second card once its prompt passes ``threshold`` tokens, else None.

    Anthropic counts prompt = input + cache writes + cache reads; OpenAI
    counts ``input_tokens`` (already the whole prompt). Either way: a
    request strictly over the threshold bills entirely at the long card.
    """
    from . import pricing
    route = provider_route(model)
    api_id = direct_api_model_id(model)
    if route == ROUTE_ANTHROPIC:
        entry = pricing.LONG_PROMPT_PRICES_USD_PER_MTOK.get(api_id)
        if entry is None:
            return None
        threshold, price = entry
        return threshold, ListPrice(input=price.input, cache_read=price.cache_read,
                                    output=price.output,
                                    cache_write=price.cache_write_5m)
    if route == ROUTE_OPENAI:
        price = pricing.OPENAI_LONG_CONTEXT_PRICES_USD_PER_MTOK.get(api_id)
        if price is None:
            return None
        return pricing.OPENAI_LONG_CONTEXT_THRESHOLD, ListPrice(
            input=price.input, cache_read=price.cached_input, output=price.output,
            cache_write=price.write_30m)
    if route == ROUTE_GOOGLE:
        entry = pricing.GOOGLE_LONG_CONTEXT_PRICES_USD_PER_MTOK.get(api_id)
        if entry is None:
            return None
        threshold, price = entry
        return threshold, ListPrice(input=price.input, cache_read=price.cached_input,
                                    output=price.output)
    return None


def build_provider(contestant, env: Mapping[str, str] | None = None,
                   **provider_kwargs) -> Provider:
    """Construct the provider for ``contestant`` (anything with ``.model`` and
    ``.reasoning``). Raises :class:`MissingApiKeyError` when the route's key is
    absent. Extra kwargs go to the provider constructor unchanged."""
    route = provider_route(contestant.model)
    if route == ROUTE_GOOGLE:
        creds = resolve_google_credentials(env)
        if creds is None:
            raise MissingApiKeyError(route, missing_credential_envs(route, env),
                                     contestant.model)
        from .gemini import GeminiProvider
        return GeminiProvider(model=contestant.model, credentials=creds,
                              reasoning=contestant.reasoning, **provider_kwargs)
    api_key, _source = resolve_route_key(route, env)
    if not api_key:
        raise MissingApiKeyError(route, ROUTE_KEY_ENVS[route], contestant.model)
    if route == ROUTE_ANTHROPIC:
        from .anthropic import AnthropicProvider as cls
    elif route == ROUTE_OPENAI:
        from .openai import OpenAIResponsesProvider as cls
    else:
        from .openrouter import OpenRouterProvider as cls
    return cls(model=contestant.model, api_key=api_key,
               reasoning=contestant.reasoning, **provider_kwargs)
