from dataclasses import dataclass
from pathlib import Path

import yaml

# Harnesses the bench knows. `raw` (direct provider API) is OMITTED from the slug.
KNOWN_HARNESSES = frozenset({"raw", "opencode", "claude-code"})

# Former per-run mechanism tokens are no longer part of contestant identity.
STRIPPED_TOKENS = frozenset({"raw", "oneshot"})

# Reasoning-effort levels the OpenRouter gateway accepts, richest → leanest. Both
# the slug suffix `/think-<level>` and the reasoning `{effort: <level>}` field draw
# from this ordered set. Kept in sync with the console/web add-model selectors.
REASONING_EFFORTS = ("max", "xhigh", "high", "medium", "low", "minimal")


@dataclass(frozen=True)
class Contestant:
    slug: str
    model: str
    vision: bool = False
    reasoning: dict | None = None


def normalize_slug(slug: str) -> str:
    """Normalize to ``[<framework>/]<model>[/think-<level>]`` identity.

    ``raw`` and ``oneshot`` are run mechanisms/modes and are stripped. Distinct
    agentic frameworks such as ``opencode`` and ``claude-code`` remain prefixes.
    Legacy and canonical orders are accepted; normalization is idempotent.
    """
    parts = [p for p in slug.split("/") if p]
    if not parts:
        return slug

    think = None
    if parts[-1].startswith("think-"):
        think = parts.pop()
    if not parts:
        return slug  # degenerate `think-x` — leave untouched

    if len(parts) == 1:
        harness, model = "raw", parts[0]
    else:
        a, b = parts[0], parts[1]
        if b in KNOWN_HARNESSES and a not in KNOWN_HARNESSES:
            model, harness = a, b        # legacy <model>/<harness>
        elif a in KNOWN_HARNESSES:
            harness, model = a, b        # canonical <harness>/<model>
        elif b == "oneshot":
            model, harness = a, b        # legacy <model>/oneshot
        elif a == "oneshot":
            harness, model = a, b        # <oneshot>/<model>
        else:
            harness, model = a, b        # new <harness>/<model> (idempotent default)

    out = []
    if harness not in STRIPPED_TOKENS:
        out.append(harness)
    out.append(model)
    if think:
        out.append(think)
    return "/".join(out)


def load_contestants(path: Path) -> dict[str, Contestant]:
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    registry: dict[str, Contestant] = {}
    for entry in raw["contestants"]:
        slug = normalize_slug(entry["slug"])
        reasoning = entry.get("reasoning")
        if isinstance(reasoning, dict) and "effort" in reasoning:
            effort = reasoning["effort"]
            if effort not in REASONING_EFFORTS:
                raise ValueError(
                    f"contestant {slug}: unknown reasoning effort {effort!r}; "
                    f"expected one of {', '.join(REASONING_EFFORTS)}"
                )
        c = Contestant(
            slug=slug,
            model=entry["model"],
            vision=bool(entry.get("vision", False)),
            reasoning=reasoning,
        )
        if c.slug in registry:
            raise ValueError(f"duplicate contestant slug: {c.slug}")
        registry[c.slug] = c
    return registry


def resolve_contestant(registry: dict[str, Contestant], arg: str) -> Contestant | None:
    """Look up a contestant by slug, normalizing the input first so old-format
    slugs (e.g. ``sonnet-5/raw`` or ``sonnet-5/oneshot``) resolve to the
    canonical identity."""
    return registry.get(normalize_slug(arg))
