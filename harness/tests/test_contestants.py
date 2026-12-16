from pathlib import Path
import pytest
from blenderbench.contestants import (
    load_contestants,
    normalize_slug,
    resolve_contestant,
)

YAML = """contestants:
  - slug: sonnet-5/raw
    model: anthropic/claude-sonnet-5
    harness: raw
    vision: true
    reasoning: {effort: high}
  - slug: blind-model/raw
    model: some/blind-model
    harness: raw
"""


def test_load_contestants_normalizes_slugs(tmp_path: Path):
    p = tmp_path / "contestants.yaml"
    p.write_text(YAML, encoding="utf-8")
    reg = load_contestants(p)
    # Legacy `<model>/raw` slugs are stored under the canonical `raw`-omitted key.
    assert reg["sonnet-5"].model == "anthropic/claude-sonnet-5"
    assert reg["sonnet-5"].vision is True
    assert reg["blind-model"].vision is False
    assert "sonnet-5/raw" not in reg


def test_load_contestants_reasoning(tmp_path: Path):
    p = tmp_path / "contestants.yaml"
    p.write_text(YAML, encoding="utf-8")
    reg = load_contestants(p)
    assert reg["sonnet-5"].reasoning == {"effort": "high"}
    assert reg["blind-model"].reasoning is None


@pytest.mark.parametrize("effort", ["minimal", "low", "medium", "high", "xhigh", "max"])
def test_load_contestants_accepts_all_gateway_efforts(tmp_path: Path, effort: str):
    p = tmp_path / "contestants.yaml"
    p.write_text(
        "contestants:\n"
        f"  - slug: m/raw/think-{effort}\n"
        "    model: some/model\n"
        "    harness: raw\n"
        f"    reasoning: {{effort: {effort}}}\n",
        encoding="utf-8",
    )
    reg = load_contestants(p)
    assert reg[f"m/think-{effort}"].reasoning == {"effort": effort}


def test_load_contestants_rejects_unknown_effort(tmp_path: Path):
    p = tmp_path / "contestants.yaml"
    p.write_text(
        "contestants:\n"
        "  - {slug: m/raw, model: some/model, harness: raw, reasoning: {effort: turbo}}\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="unknown reasoning effort"):
        load_contestants(p)


def test_resolve_contestant_accepts_old_and_new_slugs(tmp_path: Path):
    p = tmp_path / "contestants.yaml"
    p.write_text(YAML, encoding="utf-8")
    reg = load_contestants(p)
    assert resolve_contestant(reg, "sonnet-5/raw").model == "anthropic/claude-sonnet-5"
    assert resolve_contestant(reg, "sonnet-5").model == "anthropic/claude-sonnet-5"
    assert resolve_contestant(reg, "nope/raw") is None


def test_duplicate_slug_raises(tmp_path: Path):
    p = tmp_path / "contestants.yaml"
    p.write_text(
        "contestants:\n"
        "  - {slug: a/raw, model: m1, harness: raw}\n"
        "  - {slug: a/raw, model: m2, harness: raw}\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="duplicate"):
        load_contestants(p)


def test_load_contestants_ignores_legacy_harness_key(tmp_path: Path):
    path = tmp_path / "contestants.yaml"
    path.write_text(
        "contestants:\n"
        "  - {slug: sonnet-5, model: anthropic/claude-sonnet-5, harness: raw, vision: true}\n"
        "  - {slug: gpt-5.6-luna, model: openai/gpt-5.6-luna}\n",
        encoding="utf-8",
    )
    registry = load_contestants(path)
    assert registry["sonnet-5"].model == "anthropic/claude-sonnet-5"
    assert not hasattr(registry["sonnet-5"], "harness")
    assert registry["gpt-5.6-luna"].vision is False


@pytest.mark.parametrize(
    "raw,canonical",
    [
        ("sonnet-5/raw", "sonnet-5"),                          # drop raw
        ("sonnet-5", "sonnet-5"),                              # already canonical
        ("sonnet-5/raw/think-high", "sonnet-5/think-high"),   # raw + reasoning
        ("sonnet-5/think-high", "sonnet-5/think-high"),       # idempotent
        ("sonnet-5/oneshot", "sonnet-5"),
        ("oneshot/sonnet-5", "sonnet-5"),
        ("sonnet-5/oneshot/think-low", "sonnet-5/think-low"),
        ("gpt-5.6-terra/opencode", "opencode/gpt-5.6-terra"),
        ("opencode/gpt-5.6-terra", "opencode/gpt-5.6-terra"),
        ("gpt-5.6-terra/opencode/think-high", "opencode/gpt-5.6-terra/think-high"),
        ("claude-opus-4.8/claude-code", "claude-code/claude-opus-4.8"),
    ],
)
def test_normalize_slug(raw, canonical):
    assert normalize_slug(raw) == canonical
    # Normalization is idempotent.
    assert normalize_slug(canonical) == canonical


def test_real_contestants_file_has_no_harness_or_oneshot():
    import yaml as _yaml

    path = Path(__file__).resolve().parents[1] / "contestants.yaml"
    raw = _yaml.safe_load(path.read_text(encoding="utf-8"))
    for entry in raw["contestants"]:
        assert "harness" not in entry, f"{entry['slug']} still has harness:"
        assert "oneshot" not in entry["slug"], (
            f"{entry['slug']} is a legacy oneshot entry")

    registry = load_contestants(path)
    assert "sonnet-5" in registry
