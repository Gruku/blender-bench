"""Credential storage tests for the portable Windows runner."""
import os
import subprocess

import pytest

import console.runner_secrets as secrets


def test_save_openrouter_key_is_atomic_and_updates_process_state(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setattr(secrets, "_protect_with_dpapi", lambda value: "dpapi-protected")

    path = secrets.save_openrouter_key("fake-openrouter-test-secret")

    assert path == tmp_path / ".runner" / "openrouter-key.dpapi"
    assert path.read_text(encoding="utf-8") == "dpapi-protected"
    assert "fake-openrouter-test-secret" not in path.read_text(encoding="utf-8")
    assert os.environ["OPENROUTER_API_KEY"] == "fake-openrouter-test-secret"
    assert not list(path.parent.glob("*.tmp"))


@pytest.mark.parametrize("value", ["", "   ", "short", "line\nbreak"])
def test_save_openrouter_key_rejects_invalid_values(tmp_path, monkeypatch, value):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))

    with pytest.raises(secrets.SecretValidationError):
        secrets.save_openrouter_key(value)


def test_failed_protection_preserves_existing_secret_and_environment(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("OPENROUTER_API_KEY", "old-key-remains")
    path = tmp_path / ".runner" / "openrouter-key.dpapi"
    path.parent.mkdir()
    path.write_text("old-protected", encoding="utf-8")

    def fail(_value):
        raise secrets.SecretStorageError("protection failed")

    monkeypatch.setattr(secrets, "_protect_with_dpapi", fail)

    with pytest.raises(secrets.SecretStorageError):
        secrets.save_openrouter_key("fake-openrouter-new-secret")

    assert path.read_text(encoding="utf-8") == "old-protected"
    assert os.environ["OPENROUTER_API_KEY"] == "old-key-remains"


def test_clear_openrouter_key_removes_blob_and_process_state(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("OPENROUTER_API_KEY", "clear-me")
    path = tmp_path / ".runner" / "openrouter-key.dpapi"
    path.parent.mkdir()
    path.write_text("protected", encoding="utf-8")

    secrets.clear_openrouter_key()

    assert not path.exists()
    assert "OPENROUTER_API_KEY" not in os.environ


@pytest.mark.skipif(os.name != "nt", reason="Windows DPAPI compatibility check")
def test_dpapi_blob_round_trips_through_setup_script_decrypt_path(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    fake_key = "fake-openrouter-dpapi-round-trip"

    path = secrets.save_openrouter_key(fake_key)
    script = (
        "Import-Module \"$PSHOME\\Modules\\Microsoft.PowerShell.Security\\"
        "Microsoft.PowerShell.Security.psd1\"; "
        "$secure = ConvertTo-SecureString (Get-Content -LiteralPath "
        "$env:BENCH_TEST_SECRET -Raw); "
        "$credential = New-Object System.Management.Automation.PSCredential"
        "('openrouter', $secure); "
        "[Console]::Out.Write($credential.GetNetworkCredential().Password)"
    )
    env = os.environ.copy()
    env["BENCH_TEST_SECRET"] = str(path)
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )

    assert result.stdout == fake_key


def test_save_anthropic_key_uses_its_own_blob_and_env(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.delenv("BLENDERBENCH_ANTHROPIC_API_KEY", raising=False)
    # A stray general key on the runner is left alone and loses to the
    # panel key, which goes into the bench-only variable.
    monkeypatch.setenv("ANTHROPIC_API_KEY", "stray-general-key")
    monkeypatch.setenv("OPENROUTER_API_KEY", "openrouter-untouched")
    monkeypatch.setattr(secrets, "_protect_with_dpapi", lambda value: "dpapi-protected")

    path = secrets.save_anthropic_key("fake-anthropic-test-secret-value")

    assert path == tmp_path / ".runner" / "anthropic-key.dpapi"
    assert path.read_text(encoding="utf-8") == "dpapi-protected"
    assert "fake-anthropic-test-secret-value" not in path.read_text(encoding="utf-8")
    assert os.environ["BLENDERBENCH_ANTHROPIC_API_KEY"] == "fake-anthropic-test-secret-value"
    assert os.environ["ANTHROPIC_API_KEY"] == "stray-general-key"
    from blenderbench.providers.routing import resolve_route_key
    assert resolve_route_key("anthropic") == (
        "fake-anthropic-test-secret-value", "BLENDERBENCH_ANTHROPIC_API_KEY")
    assert os.environ["OPENROUTER_API_KEY"] == "openrouter-untouched"
    assert not (tmp_path / ".runner" / "openrouter-key.dpapi").exists()
    assert not list(path.parent.glob("*.tmp"))
    assert secrets.anthropic_key_persisted() is True
    assert secrets.openrouter_key_persisted() is False


@pytest.mark.parametrize("value", ["", "   ", "short", "line\nbreak", "tab\tsep-0123456789"])
def test_save_anthropic_key_rejects_invalid_values(tmp_path, monkeypatch, value):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setattr(secrets, "_protect_with_dpapi",
                        lambda _value: pytest.fail("invalid key must not be protected"))

    with pytest.raises(secrets.SecretValidationError):
        secrets.save_anthropic_key(value)


def test_failed_anthropic_protection_preserves_existing_secret_and_environment(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("BLENDERBENCH_ANTHROPIC_API_KEY", "old-key-remains")
    path = tmp_path / ".runner" / "anthropic-key.dpapi"
    path.parent.mkdir()
    path.write_text("old-protected", encoding="utf-8")

    def fail(_value):
        raise secrets.SecretStorageError("protection failed")

    monkeypatch.setattr(secrets, "_protect_with_dpapi", fail)

    with pytest.raises(secrets.SecretStorageError):
        secrets.save_anthropic_key("fake-anthropic-new-secret-value")

    assert path.read_text(encoding="utf-8") == "old-protected"
    assert os.environ["BLENDERBENCH_ANTHROPIC_API_KEY"] == "old-key-remains"


def test_clear_anthropic_key_leaves_openrouter_key(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("BLENDERBENCH_ANTHROPIC_API_KEY", "clear-me")
    monkeypatch.setenv("OPENROUTER_API_KEY", "keep-me")
    state = tmp_path / ".runner"
    state.mkdir()
    (state / "anthropic-key.dpapi").write_text("protected", encoding="utf-8")
    (state / "openrouter-key.dpapi").write_text("protected", encoding="utf-8")

    secrets.clear_anthropic_key()

    assert not (state / "anthropic-key.dpapi").exists()
    assert "BLENDERBENCH_ANTHROPIC_API_KEY" not in os.environ
    assert (state / "openrouter-key.dpapi").exists()
    assert os.environ["OPENROUTER_API_KEY"] == "keep-me"


def test_validation_error_never_contains_the_submitted_value(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))

    with pytest.raises(secrets.SecretValidationError) as raised:
        secrets.save_anthropic_key("fake-anthropic-api03 has-a-space-0123456789")

    assert "sk-ant" not in str(raised.value)


def test_load_persisted_keys_overrides_stale_inherited_env(tmp_path, monkeypatch):
    # A dead user-level BLENDERBENCH_ANTHROPIC_API_KEY used to win after every
    # console restart, silently discarding the key saved in the runner panel.
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("BLENDERBENCH_ANTHROPIC_API_KEY", "stale-env-key-0123456789")
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    state = tmp_path / ".runner"
    state.mkdir()
    (state / "anthropic-key.dpapi").write_text("blob-for-panel-key", encoding="utf-8")
    monkeypatch.setattr(secrets, "_unprotect_with_dpapi",
                        lambda blob: {"blob-for-panel-key": "panel-saved-key-0123456789\r\n"}[blob])

    assert secrets.load_persisted_keys() == {"anthropic": True}
    assert os.environ["BLENDERBENCH_ANTHROPIC_API_KEY"] == "panel-saved-key-0123456789"
    assert "OPENROUTER_API_KEY" not in os.environ


def test_load_persisted_keys_skips_unreadable_blob_and_keeps_env(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("OPENROUTER_API_KEY", "env-key-stays-0123456789")
    state = tmp_path / ".runner"
    state.mkdir()
    (state / "openrouter-key.dpapi").write_text("corrupt", encoding="utf-8")

    def fail(_blob):
        raise secrets.SecretStorageError("DPAPI unprotection failed")

    monkeypatch.setattr(secrets, "_unprotect_with_dpapi", fail)

    assert secrets.load_persisted_keys() == {"openrouter": False}
    assert os.environ["OPENROUTER_API_KEY"] == "env-key-stays-0123456789"


@pytest.mark.skipif(os.name != "nt", reason="DPAPI is Windows-only")
def test_dpapi_round_trip_for_current_user():
    value = "fake-anthropic-roundtrip-test"
    assert secrets._unprotect_with_dpapi(secrets._protect_with_dpapi(value)) == value


def test_every_key_route_has_runner_credentials():
    # The console's /api/settings/{route} and health fields come from the
    # harness route table; each route must have a blob + env var here, and
    # the panel key must land in the variable the harness reads first.
    from blenderbench.providers.routing import ROUTE_KEY_ENVS
    assert set(secrets.CREDENTIALS) == set(ROUTE_KEY_ENVS)
    for route, credential in secrets.CREDENTIALS.items():
        assert credential.env_var == ROUTE_KEY_ENVS[route][0], route


def test_save_openai_key_uses_its_own_blob_and_env(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.delenv("BLENDERBENCH_OPENAI_API_KEY", raising=False)
    # A stray general key on the runner is left alone and loses to the
    # panel key, which goes into the bench-only variable.
    monkeypatch.setenv("OPENAI_API_KEY", "stray-general-key")
    monkeypatch.setenv("BLENDERBENCH_ANTHROPIC_API_KEY", "anthropic-untouched")
    monkeypatch.setattr(secrets, "_protect_with_dpapi", lambda value: "dpapi-protected")

    path = secrets.save_provider_key("openai", "fake-openai-test-secret-value")

    assert path == tmp_path / ".runner" / "openai-key.dpapi"
    assert path.read_text(encoding="utf-8") == "dpapi-protected"
    assert os.environ["BLENDERBENCH_OPENAI_API_KEY"] == "fake-openai-test-secret-value"
    assert os.environ["OPENAI_API_KEY"] == "stray-general-key"
    from blenderbench.providers.routing import resolve_route_key
    assert resolve_route_key("openai") == (
        "fake-openai-test-secret-value", "BLENDERBENCH_OPENAI_API_KEY")
    assert os.environ["BLENDERBENCH_ANTHROPIC_API_KEY"] == "anthropic-untouched"
    assert secrets.provider_key_persisted("openai") is True
    assert secrets.provider_key_persisted("anthropic") is False
    assert not list(path.parent.glob("*.tmp"))


def test_clear_openai_key_leaves_other_keys(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("BLENDERBENCH_OPENAI_API_KEY", "clear-me")
    monkeypatch.setenv("BLENDERBENCH_ANTHROPIC_API_KEY", "keep-me")
    state = tmp_path / ".runner"
    state.mkdir()
    (state / "openai-key.dpapi").write_text("protected", encoding="utf-8")
    (state / "anthropic-key.dpapi").write_text("protected", encoding="utf-8")

    secrets.clear_provider_key("openai")

    assert not (state / "openai-key.dpapi").exists()
    assert "BLENDERBENCH_OPENAI_API_KEY" not in os.environ
    assert (state / "anthropic-key.dpapi").exists()
    assert os.environ["BLENDERBENCH_ANTHROPIC_API_KEY"] == "keep-me"


def test_load_persisted_keys_activates_the_openai_key(tmp_path, monkeypatch):
    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    monkeypatch.setenv("BLENDERBENCH_OPENAI_API_KEY", "stale-env-key-0123456789")
    state = tmp_path / ".runner"
    state.mkdir()
    (state / "openai-key.dpapi").write_text("blob-for-openai", encoding="utf-8")
    monkeypatch.setattr(secrets, "_unprotect_with_dpapi",
                        lambda blob: {"blob-for-openai": "fake-openai-panel-key\r\n"}[blob])

    assert secrets.load_persisted_keys() == {"openai": True}
    assert os.environ["BLENDERBENCH_OPENAI_API_KEY"] == "fake-openai-panel-key"
