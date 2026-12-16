# User intent: `anthropic/*`, `openai/*` and `google/*` contestants must reach
# their vendor API directly, never fall back to OpenRouter, and the CLI must say which key is
# missing.
import json
from decimal import Decimal

import pytest

from blenderbench import cli
from blenderbench.contestants import Contestant
from blenderbench.providers.anthropic import AnthropicProvider
from blenderbench.providers import anthropic as anth
from blenderbench.providers import openai as oai
from blenderbench.providers.openai import OpenAIResponsesProvider
from blenderbench.providers.openrouter import OpenRouterProvider
from blenderbench.providers.routing import (
    MissingApiKeyError, build_provider, direct_list_price, key_env_label,
    direct_long_context_price, provider_route, resolve_route_key)
from blenderbench.transcript_safety import known_secret_values, scan_text

SONNET = Contestant(slug="sonnet-5/think-high", model="anthropic/claude-sonnet-5",
                    vision=True, reasoning={"effort": "high"})
GPT = Contestant(slug="gpt", model="openai/gpt-5.6-luna", vision=True)
GLM = Contestant(slug="glm", model="z-ai/glm-5.2", vision=False)
BENCH = "BLENDERBENCH_ANTHROPIC_API_KEY"
OAI_BENCH = "BLENDERBENCH_OPENAI_API_KEY"


@pytest.fixture(autouse=True)
def _no_ambient_keys(monkeypatch):
    # The developer's own environment may carry real keys (the bench variable
    # is meant to live in the Windows user env); tests must never see them.
    for name in (BENCH, "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", OAI_BENCH,
                 "OPENAI_API_KEY", "BLENDERBENCH_GOOGLE_API_KEY", "GEMINI_API_KEY",
                 "GOOGLE_API_KEY", "BLENDERBENCH_GOOGLE_BACKEND",
                 "BLENDERBENCH_GOOGLE_CLOUD_PROJECT", "BLENDERBENCH_GOOGLE_CLOUD_LOCATION"):
        monkeypatch.delenv(name, raising=False)


def test_route_is_by_model_prefix():
    assert provider_route("anthropic/claude-opus-4.8") == "anthropic"
    assert provider_route("openai/gpt-5.6-luna") == "openai"
    assert provider_route("google/gemini-4-argon") == "google"
    # Ids the harness doesn't price/profile, and :variants, stay on OpenRouter.
    assert provider_route("google/gemini-3.5-flash") == "openrouter"
    assert provider_route("google/gemini-4-argon:batch") == "openrouter"
    assert provider_route("google/gemma-4-27b-it") == "openrouter"
    # Prefix, not substring: a model merely mentioning a vendor stays put.
    assert provider_route("someone/openai-clone") == "openrouter"
    assert provider_route("openai-like/gpt") == "openrouter"
    assert key_env_label("anthropic") == f"{BENCH} or ANTHROPIC_API_KEY"
    assert key_env_label("openai") == f"{OAI_BENCH} or OPENAI_API_KEY"
    assert key_env_label("openrouter") == "OPENROUTER_API_KEY"


@pytest.mark.parametrize("env,expected", [
    # The bench-only variable wins over the general one.
    ({BENCH: "fake-anthropic-bench", "ANTHROPIC_API_KEY": "fake-anthropic-general"},
     ("fake-anthropic-bench", BENCH)),
    ({"ANTHROPIC_API_KEY": "fake-anthropic-general"}, ("fake-anthropic-general", "ANTHROPIC_API_KEY")),
    # An empty or whitespace override counts as unset.
    ({BENCH: "", "ANTHROPIC_API_KEY": "fake-anthropic-general"},
     ("fake-anthropic-general", "ANTHROPIC_API_KEY")),
    ({BENCH: "   \t", "ANTHROPIC_API_KEY": "fake-anthropic-general"},
     ("fake-anthropic-general", "ANTHROPIC_API_KEY")),
    ({BENCH: "  fake-anthropic-padded \n"}, ("fake-anthropic-padded", BENCH)),
    ({BENCH: " ", "ANTHROPIC_API_KEY": ""}, (None, None)),
    ({}, (None, None)),
])
def test_anthropic_key_precedence(env, expected):
    assert resolve_route_key("anthropic", env) == expected


def test_openrouter_has_no_bench_variable():
    assert resolve_route_key("openrouter", {BENCH: "fake-anthropic-bench"}) == (None, None)
    assert resolve_route_key("openrouter", {"OPENROUTER_API_KEY": "sk-or"}) == (
        "sk-or", "OPENROUTER_API_KEY")


def test_provider_uses_the_bench_key_and_redacts_it():
    p = build_provider(SONNET, env={BENCH: "fake-anthropic-bench-secret",
                                    "ANTHROPIC_API_KEY": "fake-anthropic-general"})
    assert p._api_key == "fake-anthropic-bench-secret"
    assert p.redact_transcript_record({"x": "key=fake-anthropic-bench-secret"}) == {
        "x": "key=[REDACTED]"}


def test_publish_scan_knows_the_bench_variable_value():
    assert "fake-anthropic-bench-secret-value" in known_secret_values(
        {BENCH: "fake-anthropic-bench-secret-value"})


def test_anthropic_contestant_builds_anthropic_provider():
    p = build_provider(SONNET, env={"ANTHROPIC_API_KEY": "sk-ant-x"})
    assert isinstance(p, AnthropicProvider)
    assert p.route == "anthropic"
    assert p.api_model == "claude-sonnet-5"


def test_other_contestants_stay_on_openrouter():
    p = build_provider(GLM, env={"OPENROUTER_API_KEY": "sk-or", "ANTHROPIC_API_KEY": "a",
                                 "OPENAI_API_KEY": "o"})
    assert isinstance(p, OpenRouterProvider)
    assert p.route == "openrouter"


@pytest.mark.parametrize("env,expected", [
    ({OAI_BENCH: "fake-openai-bench", "OPENAI_API_KEY": "fake-openai-general"},
     ("fake-openai-bench", OAI_BENCH)),
    ({"OPENAI_API_KEY": "fake-openai-general"}, ("fake-openai-general", "OPENAI_API_KEY")),
    ({OAI_BENCH: "", "OPENAI_API_KEY": "fake-openai-general"},
     ("fake-openai-general", "OPENAI_API_KEY")),
    ({OAI_BENCH: " \t\n", "OPENAI_API_KEY": "fake-openai-general"},
     ("fake-openai-general", "OPENAI_API_KEY")),
    ({OAI_BENCH: "  fake-openai-padded \n"}, ("fake-openai-padded", OAI_BENCH)),
    ({OAI_BENCH: " ", "OPENAI_API_KEY": ""}, (None, None)),
    # Another route's keys never satisfy this one.
    ({BENCH: "sk-ant", "OPENROUTER_API_KEY": "sk-or"}, (None, None)),
])
def test_openai_key_precedence(env, expected):
    assert resolve_route_key("openai", env) == expected


def test_openai_contestant_builds_openai_provider():
    p = build_provider(GPT, env={OAI_BENCH: "fake-openai-bench-secret",
                                 "OPENAI_API_KEY": "fake-openai-general"})
    assert isinstance(p, OpenAIResponsesProvider)
    assert p.route == "openai"
    assert p.api_model == "gpt-5.6-luna"
    assert p._api_key == "fake-openai-bench-secret"
    assert p.redact_transcript_record({"x": "Bearer fake-openai-bench-secret"}) == {
        "x": "Bearer [REDACTED]"}


def test_missing_openai_key_fails_even_with_other_keys():
    with pytest.raises(MissingApiKeyError) as info:
        build_provider(GPT, env={"OPENROUTER_API_KEY": "fake-openrouter-present",
                                 "ANTHROPIC_API_KEY": "sk-ant"})
    assert info.value.route == "openai"
    assert f"{OAI_BENCH} or OPENAI_API_KEY is not set" in str(info.value)


def test_direct_list_price_per_route():
    luna = direct_list_price("openai/gpt-5.6-luna")
    assert (str(luna.input), str(luna.cache_read), str(luna.output)) == ("0.20", "0.02", "1.20")
    sonnet = direct_list_price("anthropic/claude-sonnet-5")
    assert sonnet.cache_write is not None
    assert direct_list_price("openai/gpt-future-9") is None
    assert direct_list_price("z-ai/glm-5.2") is None


@pytest.mark.parametrize("model", [
    # OpenRouter-only OpenAI-namespace ids: open-weight, effort variants.
    "openai/gpt-oss-120b", "openai/gpt-oss-20b", "openai/o4-mini-high",
    # OpenRouter `:variant` suffixes, even on models the vendor serves.
    "openai/gpt-4o:extended", "openai/gpt-5.6-luna:free",
    "anthropic/claude-3.7-sonnet:beta", "anthropic/claude-sonnet-5:thinking",
    # Unknown to the direct route's profiles and price table.
    "openai/gpt-future-9", "anthropic/claude-future-9",
])
def test_ids_the_vendor_api_lacks_stay_on_openrouter(model):
    assert provider_route(model) == "openrouter"
    p = build_provider(Contestant(slug="x", model=model, vision=False),
                       env={"OPENROUTER_API_KEY": "sk-or"})
    assert isinstance(p, OpenRouterProvider)


def test_every_known_direct_model_routes_direct():
    for api_id in oai.known_api_model_ids():
        assert provider_route(f"openai/{api_id}") == "openai", api_id
    for api_id in anth.known_api_model_ids():
        assert provider_route(f"anthropic/{api_id}") == "anthropic", api_id
    # OpenRouter-style dotted Anthropic ids map onto the dashed API ids.
    assert provider_route("anthropic/claude-opus-4.8") == "anthropic"


def test_direct_long_context_price_per_route():
    threshold, card = direct_long_context_price("openai/gpt-5.6-luna")
    assert threshold == 272_000
    assert (str(card.input), str(card.output)) == ("0.40", "1.80")
    threshold, card = direct_long_context_price("anthropic/claude-haiku-5.5")
    assert threshold == 100_000 and str(card.input) == "0.50"
    assert direct_long_context_price("openai/gpt-5.4-mini") is None
    assert direct_long_context_price("anthropic/claude-sonnet-5") is None
    assert direct_long_context_price("z-ai/glm-5.2") is None


def test_missing_anthropic_key_fails_even_with_openrouter_key():
    with pytest.raises(MissingApiKeyError) as info:
        build_provider(SONNET, env={"OPENROUTER_API_KEY": "fake-openrouter-present"})
    assert info.value.route == "anthropic"
    # The error names both places the key may come from.
    assert f"{BENCH} or ANTHROPIC_API_KEY is not set" in str(info.value)


def test_empty_key_counts_as_missing():
    with pytest.raises(MissingApiKeyError):
        build_provider(GLM, env={"OPENROUTER_API_KEY": ""})


def test_provider_kwargs_pass_through():
    p = build_provider(SONNET, env={"ANTHROPIC_API_KEY": "k"}, stream=False)
    assert p._stream is False


def test_anthropic_keys_are_caught_by_the_publish_scan():
    findings = scan_text('{"x-api-key": "sk-ant-api03-' + "a-_" * 8 + '"}', [])
    assert [f.pattern for f in findings] == ["anthropic-key"]


@pytest.mark.parametrize("key", ["sk-proj-" + "a-_" * 8,
                                 "sk-svcacct-" + "a-_" * 8,
                                 "sk-" + "a" * 22])
def test_openai_keys_are_caught_by_the_publish_scan(key):
    findings = scan_text(f'{{"authorization": "{key}"}}', [])
    assert [f.pattern for f in findings] in (["openai-key"], ["openai-project-key"])


def test_encrypted_reasoning_blobs_are_not_mistaken_for_keys():
    # Encrypted reasoning is URL-safe base64 (it has '-' and '_'); an "sk-"
    # inside such a blob is noise, not a key, and must not withhold the
    # transcript at publish time.
    blob = "gAAAAABpQx" + "Zq3_" * 10 + "sk-" + "a" * 22 + "_w-k" * 10
    assert scan_text(f'{{"encrypted_content": "{blob}"}}', []) == []


# --- CLI ---------------------------------------------------------------------

def _env(tmp_path, contestants: str):
    (tmp_path / "tasks").mkdir()
    (tmp_path / "runs").mkdir()
    (tmp_path / "tasks" / "smoke.md").write_text(
        "id: smoke\ntitle: S\ncategory: modeling\ndifficulty: 1\n"
        "capture: stills\n---\nmake a cube\n", encoding="utf-8")
    (tmp_path / "contestants.yaml").write_text(contestants, encoding="utf-8")
    (tmp_path / "blender.exe").write_text("")
    cfg = tmp_path / "config.toml"
    cfg.write_text(
        f'blender_exe = "{(tmp_path / "blender.exe").as_posix()}"\n'
        'runs_root = "runs"\ntasks_root = "tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 5\nlaunch_timeout_s = 1\n', encoding="utf-8")
    return cfg


MIXED = ("contestants:\n"
         "  - {slug: s, model: anthropic/claude-sonnet-5}\n"
         "  - {slug: m, model: prov/m}\n")


def test_run_anthropic_contestant_without_key_fails_clearly(tmp_path, monkeypatch, capsys):
    cfg = _env(tmp_path, MIXED)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    code = cli.main(["run", "--task", "smoke", "--contestant", "s", "--config", str(cfg)])
    assert code == 2
    assert f"{BENCH} or ANTHROPIC_API_KEY is not set" in capsys.readouterr().err


def test_run_records_the_route_in_metrics(tmp_path, monkeypatch):
    cfg = _env(tmp_path, MIXED)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-x")
    seen = {}

    async def fake_run_once(task, contestant, config, provider, rep=1, mode="full"):
        seen["provider"] = provider
        run_dir = tmp_path / "runs" / "r"
        run_dir.mkdir()
        (run_dir / "metrics.json").write_text(json.dumps({
            "status": "ok", "done_declared": True, "tool_calls": 0, "cost_usd": None}))
        return run_dir

    monkeypatch.setattr(cli, "run_once", fake_run_once)
    assert cli.main(["run", "--task", "smoke", "--contestant", "s",
                     "--config", str(cfg)]) == 0
    assert seen["provider"].route == "anthropic"


def test_doctor_checks_each_routes_key_and_prices(tmp_path, monkeypatch, capsys):
    # A profiled-but-unpriced model is the one way a direct route can lack a
    # price (unknown ids never route direct).
    monkeypatch.setitem(anth._PROFILES, "claude-profiled-only",
                        anth._PROFILES["claude-sonnet-5"])
    cfg = _env(tmp_path, MIXED + "  - {slug: f, model: anthropic/claude-profiled-only}\n"
               "  - {slug: b, model: anthropic/claude-future-9}\n")
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    code = cli.main(["doctor", "--config", str(cfg)])
    out = capsys.readouterr().out
    assert code == 1
    assert (f"[FAIL] {BENCH} or ANTHROPIC_API_KEY set (2 anthropic contestant(s))"
            in out)
    # claude-future-9 is unknown to the direct route, so it is OpenRouter's.
    assert "[PASS] OPENROUTER_API_KEY set (2 openrouter contestant(s))" in out
    assert "[FAIL] anthropic contestants priced" in out
    assert "anthropic/claude-profiled-only" in out


def test_doctor_passes_with_priced_anthropic_contestants(tmp_path, monkeypatch, capsys):
    cfg = _env(tmp_path, MIXED)
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    assert cli.main(["doctor", "--config", str(cfg)]) == 0
    assert "[PASS] anthropic contestants priced" in capsys.readouterr().out


@pytest.mark.parametrize("env,source", [
    ({BENCH: "fake-anthropic-bench-secret", "ANTHROPIC_API_KEY": "fake-anthropic-general-secret"}, BENCH),
    ({"ANTHROPIC_API_KEY": "fake-anthropic-general-secret"}, "ANTHROPIC_API_KEY"),
    ({BENCH: "  ", "ANTHROPIC_API_KEY": "fake-anthropic-general-secret"}, "ANTHROPIC_API_KEY"),
])
def test_doctor_names_the_key_source_never_the_value(tmp_path, monkeypatch, capsys,
                                                     env, source):
    cfg = _env(tmp_path, MIXED)
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-secret")
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    assert cli.main(["doctor", "--config", str(cfg)]) == 0
    out = capsys.readouterr().out
    assert f"[PASS] {source} set (1 anthropic contestant(s))" in out
    assert "secret" not in out


WITH_OPENAI = MIXED + "  - {slug: g, model: openai/gpt-5.6-luna}\n"


def test_run_openai_contestant_without_key_fails_clearly(tmp_path, monkeypatch, capsys):
    cfg = _env(tmp_path, WITH_OPENAI)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    code = cli.main(["run", "--task", "smoke", "--contestant", "g", "--config", str(cfg)])
    assert code == 2
    assert f"{OAI_BENCH} or OPENAI_API_KEY is not set" in capsys.readouterr().err


def test_run_openai_contestant_records_openai_route(tmp_path, monkeypatch):
    cfg = _env(tmp_path, WITH_OPENAI)
    monkeypatch.setenv(OAI_BENCH, "sk-proj-x")
    seen = {}

    async def fake_run_once(task, contestant, config, provider, rep=1, mode="full"):
        seen["provider"] = provider
        run_dir = tmp_path / "runs" / "r"
        run_dir.mkdir()
        (run_dir / "metrics.json").write_text(json.dumps({
            "status": "ok", "done_declared": True, "tool_calls": 0, "cost_usd": None}))
        return run_dir

    monkeypatch.setattr(cli, "run_once", fake_run_once)
    assert cli.main(["run", "--task", "smoke", "--contestant", "g",
                     "--config", str(cfg)]) == 0
    assert seen["provider"].route == "openai"


def test_doctor_checks_openai_key_and_prices(tmp_path, monkeypatch, capsys):
    monkeypatch.setitem(oai._PROFILES, "gpt-future-9", oai._PROFILES["gpt-6-sol"])
    cfg = _env(tmp_path, WITH_OPENAI + "  - {slug: f, model: openai/gpt-future-9}\n")
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    code = cli.main(["doctor", "--config", str(cfg)])
    out = capsys.readouterr().out
    assert code == 1
    assert f"[FAIL] {OAI_BENCH} or OPENAI_API_KEY set (2 openai contestant(s))" in out
    assert "[FAIL] openai contestants priced" in out
    assert "openai/gpt-future-9" in out
    assert "[PASS] anthropic contestants priced" in out


def test_doctor_passes_with_priced_openai_contestants(tmp_path, monkeypatch, capsys):
    cfg = _env(tmp_path, WITH_OPENAI)
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    monkeypatch.setenv("OPENAI_API_KEY", "fake-openai-secret-value")
    assert cli.main(["doctor", "--config", str(cfg)]) == 0
    out = capsys.readouterr().out
    assert "[PASS] OPENAI_API_KEY set (1 openai contestant(s))" in out
    assert "[PASS] openai contestants priced" in out
    assert "secret" not in out


def test_publish_scan_knows_the_openai_bench_variable_value():
    assert "fake-openai-bench-secret-value" in known_secret_values(
        {OAI_BENCH: "fake-openai-bench-secret-value"})


# --- Google route (web-launch-058) -------------------------------------------

GEMINI = Contestant(slug="argon", model="google/gemini-4-argon", vision=True)
WITH_GOOGLE = MIXED + "  - {slug: gm, model: google/gemini-4-argon}\n"


def test_google_key_label_names_both_backends():
    label = key_env_label("google")
    assert label == ("BLENDERBENCH_GOOGLE_API_KEY or GEMINI_API_KEY or GOOGLE_API_KEY"
                     " or BLENDERBENCH_GOOGLE_CLOUD_PROJECT")


def test_google_list_price_is_todays_card():
    price = direct_list_price("google/gemini-4-hydrogen")
    assert (price.input, price.output, price.cache_read) == (
        Decimal("1.50"), Decimal("7.50"), Decimal("0.075"))
    assert price.cache_write is None
    assert direct_long_context_price("google/gemini-4-argon") is None
    threshold, card = direct_long_context_price("google/gemini-3.1-pro-preview")
    assert (threshold, card.input, card.output) == (200_000, Decimal("4.00"), Decimal("18.00"))


def test_missing_google_credentials_fail_even_with_other_keys():
    with pytest.raises(MissingApiKeyError) as info:
        build_provider(GEMINI, env={"OPENROUTER_API_KEY": "sk-or", "OPENAI_API_KEY": "x"})
    assert info.value.route == "google"


@pytest.mark.parametrize("key", ["AIza" + "b-_" * 11 + "bb",
                                 "AIza" + "b" * 35])
def test_google_keys_are_caught_by_the_publish_scan(key):
    assert [f.pattern for f in scan_text(f'{{"x-goog-api-key": "{key}"}}', [])] == [
        "google-api-key"]
    # Also right after a JSON escape.
    assert scan_text('"text": "key:\\n' + key + '"', [])


def test_google_service_account_and_tokens_are_caught_by_the_publish_scan():
    line = ('{"type": "service_account", "private_key_id": "' + "a1" * 20 + '", '
            '"private_key": "-----BEGIN ' + 'PRIVATE KEY-----\\nMIIE"}')
    patterns = {f.pattern for f in scan_text(line, [])}
    assert {"google-service-account", "private-key"} <= patterns
    # JSON-in-JSON (a wire body inside a transcript line).
    nested = '"body": "{\\"private_key_id\\": \\"' + "b2" * 20 + '\\"}"'
    assert [f.pattern for f in scan_text(nested, [])] == ["google-service-account"]
    assert [f.pattern for f in scan_text('"t": "ya29.' + "a" * 28 + '"', [])] == [
        "google-oauth-token"]


def test_thought_signatures_are_not_mistaken_for_keys():
    # Signatures are opaque base64 that may contain a key-shaped run; they are
    # blanked before the shape scan, in both the stored and the wire spelling.
    sig = "Q2lZ" + "AIza" + "x" * 35 + "-_" + "Zz9" * 10
    for key in ("thought_signature", "thoughtSignature"):
        assert scan_text('{"' + key + '": "' + sig + '"}', []) == []
        assert scan_text('"body": "{\\"' + key + '\\": \\"' + sig + '\\"}"', []) == []


def test_publish_scan_knows_the_google_bench_variable_value():
    assert "fake-google-bench-secret-value" in known_secret_values(
        {"BLENDERBENCH_GOOGLE_API_KEY": "fake-google-bench-secret-value"})


def test_run_google_contestant_without_credentials_fails_clearly(tmp_path, monkeypatch,
                                                                 capsys):
    cfg = _env(tmp_path, WITH_GOOGLE)
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    code = cli.main(["run", "--task", "smoke", "--contestant", "gm", "--config", str(cfg)])
    assert code == 2
    err = capsys.readouterr().err
    assert "GEMINI_API_KEY" in err and "BLENDERBENCH_GOOGLE_CLOUD_PROJECT" in err


@pytest.mark.parametrize("env,backend", [
    ({"GEMINI_API_KEY": "AIza-x"}, "gemini-api"),
    ({"BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "proj"}, "vertex"),
])
def test_run_google_contestant_records_route_and_backend(tmp_path, monkeypatch, env,
                                                         backend):
    cfg = _env(tmp_path, WITH_GOOGLE)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    seen = {}

    async def fake_run_once(task, contestant, config, provider, rep=1, mode="full"):
        seen["provider"] = provider
        run_dir = tmp_path / "runs" / "r"
        run_dir.mkdir()
        (run_dir / "metrics.json").write_text(json.dumps({
            "status": "ok", "done_declared": True, "tool_calls": 0, "cost_usd": None}))
        return run_dir

    monkeypatch.setattr(cli, "run_once", fake_run_once)
    assert cli.main(["run", "--task", "smoke", "--contestant", "gm",
                     "--config", str(cfg)]) == 0
    assert (seen["provider"].route, seen["provider"].backend) == ("google", backend)


def test_doctor_names_the_google_backend_and_checks_adc(tmp_path, monkeypatch, capsys):
    cfg = _env(tmp_path, WITH_GOOGLE)
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    monkeypatch.setenv("BLENDERBENCH_GOOGLE_CLOUD_PROJECT", "secret-project-id")
    monkeypatch.setattr(cli, "_vertex_adc_problem", lambda: "no ADC")
    code = cli.main(["doctor", "--config", str(cfg)])
    out = capsys.readouterr().out
    assert code == 1
    assert ("[PASS] Vertex AI via BLENDERBENCH_GOOGLE_CLOUD_PROJECT set "
            "(1 google contestant(s))") in out
    assert "[FAIL] Vertex AI Application Default Credentials found" in out
    assert "[PASS] google contestants priced" in out
    assert "secret-project-id" not in out
    monkeypatch.setattr(cli, "_vertex_adc_problem", lambda: None)
    assert cli.main(["doctor", "--config", str(cfg)]) == 0


def test_doctor_with_a_gemini_key_needs_no_adc(tmp_path, monkeypatch, capsys):
    cfg = _env(tmp_path, WITH_GOOGLE)
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    monkeypatch.setenv("GEMINI_API_KEY", "fake-google-secret-value")
    monkeypatch.setattr(cli, "_vertex_adc_problem",
                        lambda: pytest.fail("ADC is only checked for Vertex AI"))
    assert cli.main(["doctor", "--config", str(cfg)]) == 0
    out = capsys.readouterr().out
    assert "[PASS] GEMINI_API_KEY set (1 google contestant(s))" in out
    assert "secret" not in out


def test_doctor_warns_when_both_google_backends_are_configured(tmp_path, monkeypatch, capsys):
    cfg = _env(tmp_path, WITH_GOOGLE)
    monkeypatch.setattr(cli.shutil, "which", lambda name: "C:/uvx.exe")
    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    monkeypatch.setenv("GEMINI_API_KEY", "fake-google-secret-value")
    monkeypatch.setenv("BLENDERBENCH_GOOGLE_CLOUD_PROJECT", "proj")
    assert cli.main(["doctor", "--config", str(cfg)]) == 0
    out = capsys.readouterr().out
    assert ("[WARN] both GEMINI_API_KEY and BLENDERBENCH_GOOGLE_CLOUD_PROJECT are set: "
            "google/* runs use the Gemini API (the key wins)") in out
    monkeypatch.setenv("BLENDERBENCH_GOOGLE_BACKEND", "gemini-api")
    assert cli.main(["doctor", "--config", str(cfg)]) == 0
    assert "[WARN]" not in capsys.readouterr().out


def test_gcloud_refresh_tokens_are_caught_by_the_publish_scan():
    token = "1//0gAbC-dEf_0123456789abcdefghijKLMNOP"
    plain = '{"client_id": "x", "refresh_token": "' + token + '", "type": "authorized_user"}'
    nested = '"body": "{\\"refresh_token\\": \\"' + token + '\\"}"'
    for line in (plain, nested):
        assert [f.pattern for f in scan_text(line, [])] == ["google-refresh-token"]


@pytest.mark.parametrize("effort", ["medium", "xhigh"])
def test_astra_63_catalog_id_uses_openai(effort):
    model = "openai/gpt-6.3-astra"
    reasoning = {"effort": effort}
    contestant = Contestant(slug=f"gpt-6.3-astra/think-{effort}", model=model,
                            vision=True, reasoning=reasoning)
    provider = build_provider(contestant, env={OAI_BENCH: "test", "OPENROUTER_API_KEY": "other"})
    assert isinstance(provider, OpenAIResponsesProvider)
    assert provider.api_model == "gpt-6.3-astra"
    assert oai.reasoning_params(provider.api_model, reasoning)["reasoning"] == reasoning
    assert direct_list_price(model).input == Decimal("8")
    threshold, price = direct_long_context_price(model)
    assert threshold == 272_000
    assert price.output == Decimal("60")
