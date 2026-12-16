"""Hermetic TestClient tests for the Run Console backend.

No Blender, no network. The app is pointed at a temp fixture repo via
BENCH_REPO_ROOT, and run_once is monkeypatched to a fake that never touches
Blender.
"""
import asyncio
import json
import os
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest
import respx
import yaml
from fastapi.testclient import TestClient
from httpx import Response

import console.app as appmod
from blenderbench.blender.control import RunControl
from blenderbench.providers.routing import (
    ROUTE_KEY_ENVS,
    MissingApiKeyError,
    missing_credential_envs,
    provider_route,
    route_configured,
)
from console.app import app
from console.paths import google_secret_path, openai_secret_path

CONFIG_TOML = """\
blender_exe = "C:/nonexistent/blender.exe"
runs_root = "../runs"
tasks_root = "../tasks"
mcp_command = ["blender-mcp"]
tool_call_timeout_s = 180
launch_timeout_s = 90

[capture]
engine = "BLENDER_EEVEE"
resolution = 1024
samples = 64
turntable_frames = 4
"""

CONTESTANTS_YAML = """\
contestants:
  # seeded entries — comment must survive appends
  - slug: sonnet-5/raw
    model: anthropic/claude-sonnet-5
    harness: raw
    vision: true
  - slug: gpt-5.2/raw
    model: openai/gpt-5.2
    harness: raw
    vision: true
"""

TASK_A = """\
id: smoke-cube
title: A single cube
category: modeling
difficulty: 1
rigidity: 5
capture: stills
deliverable: glb
budget: {tool_calls: 5, wall_clock_min: 5}
---
Create a single cube at the world origin.
"""

TASK_B = """\
id: cabin-pond
title: Cabin by a pond
category: scene
difficulty: 3
rigidity: 2
capture: turntable
budget: {tool_calls: 50, wall_clock_min: 30}
---
Build a small cabin next to a pond.
"""

SYSTEM_PROMPT = """\
id: blender-bench
title: Blender-Bench competition prompt
version: v1
---
You are participating in Blender-Bench.
"""

FIXTURE_METRICS = {
    "run_id": "smoke-cube__sonnet-5-raw__r1__20260713-101010",
    "task": "smoke-cube",
    "slug": "sonnet-5/raw",
    "model": "anthropic/claude-sonnet-5",
    "harness": "raw",
    "mode": "full",
    "status": "ok",
    "done_declared": True,
    "tool_calls": 4,
    "cost_usd": 0.0123,
    "cached_tokens": 512,
    "tokens_in": 8000,
    "tokens_out": 1500,
    "errors": [],
}


@pytest.fixture
def repo(tmp_path, monkeypatch):
    (tmp_path / "harness").mkdir()
    (tmp_path / "tasks").mkdir()
    (tmp_path / "tasks" / "_system").mkdir()
    (tmp_path / "tasks" / "_system" / "categories").mkdir()
    (tmp_path / "harness" / "config.toml").write_text(CONFIG_TOML, encoding="utf-8")
    (tmp_path / "harness" / "contestants.yaml").write_text(
        CONTESTANTS_YAML, encoding="utf-8"
    )
    (tmp_path / "tasks" / "smoke-cube.md").write_text(TASK_A, encoding="utf-8")
    (tmp_path / "tasks" / "cabin-pond.md").write_text(TASK_B, encoding="utf-8")
    (tmp_path / "tasks" / "_system" / "system.md").write_text(
        SYSTEM_PROMPT, encoding="utf-8"
    )
    (tmp_path / "tasks" / "_system" / "categories" / "animation.md").write_text(
        "id: animation\ntitle: Animation addendum\nversion: v2\n---\nPlayback.\n",
        encoding="utf-8",
    )

    # A completed fixture run dir with metrics + a hero render.
    run_dir = tmp_path / "runs" / FIXTURE_METRICS["run_id"]
    (run_dir / "renders").mkdir(parents=True)
    (run_dir / "metrics.json").write_text(
        json.dumps(FIXTURE_METRICS), encoding="utf-8"
    )
    (run_dir / "renders" / "hero.png").write_bytes(b"\x89PNG fake")
    (run_dir / "renders" / "turn_00.png").write_bytes(b"\x89PNG fake")
    (run_dir / "scene.glb").write_bytes(b"glTF fake")
    (run_dir / "scene.preview.glb").write_bytes(b"glTF baked fake")

    monkeypatch.setenv("BENCH_REPO_ROOT", str(tmp_path))
    # No LAN TLS listener on 8767 from tests that set a runner token;
    # test_lan_sync.py starts one on an ephemeral port itself.
    monkeypatch.setenv("BENCH_LAN_TLS_PORT", "off")
    # Reset module-level queue state between tests.
    appmod._PENDING.clear()
    appmod._DONE.clear()
    appmod._CURRENT = None
    appmod._CURRENT_CONTROL = None
    appmod._WORKER = None
    appmod._JOB_COUNTER = 0
    appmod._JOB_REQUESTS.clear()
    appmod._EVAL_OUTCOMES.clear()
    appmod._PAUSED_REASON = None
    appmod._PAUSED_JOB_ID = None
    appmod._PAUSED_ISO = None
    appmod._PAUSED_KIND = None
    appmod._SHUTTING_DOWN = False
    # Reset the OpenRouter catalog cache so tests don't leak into each other.
    appmod._MODELS_CACHE = None
    appmod._MODELS_FETCHED_AT = None
    # Never construct a real provider: keep the real route/key contract but
    # hand the (faked) runner a placeholder instead of an API client.
    # Hermetic per-route keys: a developer shell's real keys must not leak in.
    for env_vars in ROUTE_KEY_ENVS.values():
        for env_var in env_vars:
            monkeypatch.delenv(env_var, raising=False)
    for env_var in ("BLENDERBENCH_GOOGLE_BACKEND", "BLENDERBENCH_GOOGLE_CLOUD_PROJECT",
                    "BLENDERBENCH_GOOGLE_CLOUD_LOCATION"):
        monkeypatch.delenv(env_var, raising=False)
    BUILT_PROVIDERS.clear()
    monkeypatch.setattr(appmod, "build_provider", _fake_build_provider)
    # The openai store entry as runner_secrets.CREDENTIALS defines it (added
    # with web-launch-056); setting it here keeps these API tests independent
    # of that module, whose own tests pin the real entry.
    monkeypatch.setitem(
        appmod.runner_secrets.CREDENTIALS, "openai",
        appmod.runner_secrets.ProviderCredential(
            "OpenAI", "BLENDERBENCH_OPENAI_API_KEY", openai_secret_path))
    # Same for the google entry (web-launch-058).
    monkeypatch.setitem(
        appmod.runner_secrets.CREDENTIALS, "google",
        appmod.runner_secrets.ProviderCredential(
            "Google", "BLENDERBENCH_GOOGLE_API_KEY", google_secret_path))
    return tmp_path


def _add_openrouter_contestant(repo):
    """glm-5.2 (z-ai/*) -> openrouter, the route no fixture contestant uses."""
    path = repo / "harness" / "contestants.yaml"
    path.write_text(path.read_text(encoding="utf-8")
                    + "  - slug: glm-5.2/raw\n    model: z-ai/glm-5.2\n"
                      "    harness: raw\n    vision: false\n", encoding="utf-8")


def _patch_store(monkeypatch, route, *, save=None, clear=None):
    """Fake the runner key store for ``route`` (the console calls the generic
    key_slots.save_provider_key / clear_provider_key). Any other route
    reaching the store fails the test, so one route can never touch another."""
    store = appmod.key_slots
    saves = getattr(store.save_provider_key, "_fake_saves", None)
    if saves is None:
        saves, clears = {}, {}

        def fake_save(r, value):
            if r not in saves:
                pytest.fail(f"the {r} key store must not be touched")
            return saves[r](value)

        def fake_clear(r):
            if r not in clears:
                pytest.fail(f"the {r} key store must not be touched")
            return clears[r]()

        fake_save._fake_saves = saves
        fake_save._fake_clears = clears
        monkeypatch.setattr(store, "save_provider_key", fake_save)
        monkeypatch.setattr(store, "clear_provider_key", fake_clear)
    clears = store.save_provider_key._fake_clears
    if save is not None:
        saves[route] = save
    if clear is not None:
        clears[route] = clear


class _FakeProvider:
    def __init__(self, model, route):
        self.model = model
        self.route = route


BUILT_PROVIDERS: list[_FakeProvider] = []


def _fake_build_provider(contestant, env=None, **_kwargs):
    env = os.environ if env is None else env
    route = provider_route(contestant.model)
    if not route_configured(route, env):
        raise MissingApiKeyError(route, missing_credential_envs(route, env),
                                 contestant.model)
    provider = _FakeProvider(contestant.model, route)
    BUILT_PROVIDERS.append(provider)
    return provider


def _set_provider_keys(monkeypatch, *, openrouter=True, anthropic=True, openai=True):
    """Configure the per-route keys; fixture contestants span the direct
    routes (sonnet-5 -> anthropic, gpt-5.2 -> openai); tests that need an
    OpenRouter contestant add one with _add_openrouter_contestant."""
    for env_var, wanted in (("OPENROUTER_API_KEY", openrouter),
                            ("ANTHROPIC_API_KEY", anthropic),
                            ("OPENAI_API_KEY", openai)):
        if wanted:
            monkeypatch.setenv(env_var, "sk-test")
        else:
            monkeypatch.delenv(env_var, raising=False)


@pytest.fixture
def client(repo):
    # Context-managed so the portal event loop stays alive and the background
    # queue worker actually advances between requests.
    with TestClient(app) as c:
        yield c


def test_health_reports_runner_readiness(client, monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-test")
    monkeypatch.setattr(
        appmod.runner_mcp,
        "inspect_official_mcp",
        lambda _root, command: {
            "ready": True,
            "distribution": "Blender Lab",
            "release": "1.0.0",
            "source": "https://projects.blender.org/lab/blender_mcp",
            "lifecycle": "per-eval",
            "port": 9876,
            "bridge": {
                "present": True,
                "verified": True,
                "command": command[0],
                "version": "1.0.0",
            },
            "addon": {
                "present": True,
                "verified": True,
                "version": "1.0.0",
                "maintainer": "Blender Lab",
                "bundle_verified": True,
            },
            "server_bundle": {
                "present": True,
                "verified": True,
                "version": "1.0.0",
                "author": "Blender Lab",
                "bundle_verified": True,
            },
            "bootstrap": {"present": True},
        },
    )

    response = client.get("/api/health")

    assert response.status_code == 200
    body = response.json()
    assert body["service"] == "blender-bench-runner"
    assert body["status"] == "degraded"
    assert body["hostname"]
    assert body["openrouter_key_configured"] is True
    assert body["openrouter_key_persisted"] is False
    assert body["anthropic_key_configured"] is False
    assert body["anthropic_key_persisted"] is False
    assert body["openai_key_configured"] is False
    assert body["openai_key_persisted"] is False
    assert body["blender"]["configured"] is True
    assert body["blender"]["exists"] is False
    assert body["mcp"]["ready"] is True
    assert body["mcp"]["lifecycle"] == "per-eval"
    assert body["mcp"]["distribution"] == "Blender Lab"
    assert body["mcp"]["release"] == "1.0.0"
    assert body["mcp"]["bridge"]["version"] == "1.0.0"
    assert body["mcp"]["bridge"]["verified"] is True
    assert body["mcp"]["addon"]["version"] == "1.0.0"
    assert body["mcp"]["addon"]["maintainer"] == "Blender Lab"
    assert body["mcp"]["bootstrap"]["present"] is True
    assert body["queue"] == {"running": 0, "pending": 0, "paused": False}


def _make_runner_otherwise_ready(repo, monkeypatch):
    """Blender present + MCP ready, so only provider keys decide readiness."""
    blender = repo / "blender.exe"
    blender.write_bytes(b"fixture")
    config = repo / "harness" / "config.toml"
    config.write_text(
        config.read_text(encoding="utf-8").replace(
            'blender_exe = "C:/nonexistent/blender.exe"',
            f'blender_exe = "{blender.as_posix()}"',
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        appmod.runner_mcp, "inspect_official_mcp",
        lambda _root, _command: {"ready": True},
    )


@pytest.mark.parametrize(
    ("openrouter", "anthropic", "openai", "status"),
    [
        (True, False, False, "ok"),
        (False, True, False, "ok"),
        (False, False, True, "ok"),
        (True, True, True, "ok"),
        (False, False, False, "degraded"),
    ],
)
def test_health_ready_needs_at_least_one_provider_key(
    client, repo, monkeypatch, openrouter, anthropic, openai, status
):
    _make_runner_otherwise_ready(repo, monkeypatch)
    _set_provider_keys(monkeypatch, openrouter=openrouter, anthropic=anthropic,
                       openai=openai)

    body = client.get("/api/health").json()

    assert body["blender"]["exists"] is True
    assert body["status"] == status
    assert body["openrouter_key_configured"] is openrouter
    assert body["anthropic_key_configured"] is anthropic
    assert body["openai_key_configured"] is openai
    assert "sk-test" not in json.dumps(body)


def test_health_reports_missing_mcp_bridge(client, repo):
    config = repo / "harness" / "config.toml"
    config.write_text(
        config.read_text(encoding="utf-8").replace(
            'mcp_command = ["blender-mcp"]',
            'mcp_command = ["C:/missing/blender-mcp.exe"]',
        ),
        encoding="utf-8",
    )

    body = client.get("/api/health").json()

    assert body["status"] == "degraded"
    assert body["mcp"]["ready"] is False
    assert body["mcp"]["bridge"]["present"] is False


def test_runner_token_protects_api_and_artifacts(client, monkeypatch):
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", "pairing-secret")

    assert client.get("/api/health").status_code == 401
    assert client.get("/api/tasks").status_code == 401
    assert client.get(f"/runs/{FIXTURE_METRICS['run_id']}/renders/hero.png").status_code == 401

    headers = {"X-Blender-Bench-Token": "pairing-secret"}
    health = client.get("/api/health", headers=headers)
    artifact = client.get(
        f"/runs/{FIXTURE_METRICS['run_id']}/renders/hero.png", headers=headers
    )

    assert health.status_code == 200
    assert health.json()["auth_required"] is True
    assert artifact.status_code == 200


def test_runner_token_rejects_wrong_value(client, monkeypatch):
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", "expected")

    response = client.get(
        "/api/health", headers={"X-Blender-Bench-Token": "not-expected"}
    )

    assert response.status_code == 401
    assert response.json()["error"] == "runner authentication required"


def test_openrouter_key_endpoint_is_token_protected(client, monkeypatch):
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", "pairing-secret")

    response = client.post(
        "/api/settings/openrouter",
        json={"api_key": "fake-openrouter-test-secret"},
    )

    assert response.status_code == 401


def test_openrouter_key_endpoint_persists_without_echoing(client, repo, monkeypatch):
    captured = []

    def save(value):
        captured.append(value)
        monkeypatch.setenv("OPENROUTER_API_KEY", value)
        path = repo / ".runner" / "openrouter-key.dpapi"
        path.parent.mkdir(exist_ok=True)
        path.write_text("protected", encoding="utf-8")
        return path

    _patch_store(monkeypatch, "openrouter", save=save)

    response = client.post(
        "/api/settings/openrouter",
        json={"api_key": "fake-openrouter-test-secret"},
    )

    assert response.status_code == 200
    assert response.json() == {"configured": True, "persisted": True}
    assert "fake-openrouter-test-secret" not in response.text
    assert captured == ["fake-openrouter-test-secret"]
    health = client.get("/api/health").json()
    assert health["openrouter_key_configured"] is True
    assert health["openrouter_key_persisted"] is True


def test_openrouter_key_endpoint_rejects_mutation_during_active_run(
    client, monkeypatch
):
    appmod._CURRENT = appmod.Job(id="j1", task="smoke-cube", contestant="sonnet-5")
    save = lambda _value: pytest.fail("secret store must not run")
    _patch_store(monkeypatch, "openrouter", save=save)

    response = client.post(
        "/api/settings/openrouter",
        json={"api_key": "fake-openrouter-test-secret"},
    )

    assert response.status_code == 409
    assert "running" in response.json()["error"].lower()


def test_openrouter_key_endpoint_clears_persistence(client, repo, monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "clear-me")
    path = repo / ".runner" / "openrouter-key.dpapi"
    path.parent.mkdir(exist_ok=True)
    path.write_text("protected", encoding="utf-8")

    def clear():
        path.unlink(missing_ok=True)
        monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)

    _patch_store(monkeypatch, "openrouter", clear=clear)

    response = client.delete("/api/settings/openrouter")

    assert response.status_code == 200
    assert response.json() == {"configured": False, "persisted": False}
    assert client.get("/api/health").json()["openrouter_key_configured"] is False


def test_openrouter_key_endpoint_hides_storage_failure(client, monkeypatch):
    def fail(_value):
        raise appmod.runner_secrets.SecretStorageError("sensitive diagnostics")

    _patch_store(monkeypatch, "openrouter", save=fail)

    response = client.post(
        "/api/settings/openrouter",
        json={"api_key": "fake-openrouter-test-secret"},
    )

    assert response.status_code == 500
    assert response.json() == {"error": "Could not protect the OpenRouter key."}
    assert "sensitive diagnostics" not in response.text


ANTHROPIC_TEST_KEY = "fake-anthropic-test-secret-value"


def test_anthropic_key_endpoint_is_token_protected(client, monkeypatch):
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", "pairing-secret")

    response = client.post(
        "/api/settings/anthropic", json={"api_key": ANTHROPIC_TEST_KEY},
    )

    assert response.status_code == 401
    assert client.delete("/api/settings/anthropic").status_code == 401


def test_anthropic_key_endpoint_persists_without_echoing(client, repo, monkeypatch):
    captured = []

    def save(value):
        captured.append(value)
        monkeypatch.setenv("ANTHROPIC_API_KEY", value)
        path = repo / ".runner" / "anthropic-key.dpapi"
        path.parent.mkdir(exist_ok=True)
        path.write_text("protected", encoding="utf-8")
        return path

    _patch_store(monkeypatch, "anthropic", save=save)

    response = client.post(
        "/api/settings/anthropic", json={"api_key": ANTHROPIC_TEST_KEY},
    )

    assert response.status_code == 200
    assert response.json() == {"configured": True, "persisted": True}
    assert ANTHROPIC_TEST_KEY not in response.text
    assert captured == [ANTHROPIC_TEST_KEY]
    health = client.get("/api/health")
    assert ANTHROPIC_TEST_KEY not in health.text
    assert health.json()["anthropic_key_configured"] is True
    assert health.json()["anthropic_key_persisted"] is True
    assert health.json()["openrouter_key_configured"] is False


def test_anthropic_key_endpoint_rejects_mutation_during_active_run(
    client, monkeypatch
):
    appmod._CURRENT = appmod.Job(id="j1", task="smoke-cube", contestant="sonnet-5")
    _patch_store(monkeypatch, "anthropic",
                 save=lambda _value: pytest.fail("secret store must not run"),
                 clear=lambda: pytest.fail("secret store must not run"))

    saved = client.post(
        "/api/settings/anthropic", json={"api_key": ANTHROPIC_TEST_KEY},
    )
    cleared = client.delete("/api/settings/anthropic")

    assert saved.status_code == 409
    assert "running" in saved.json()["error"].lower()
    assert "Anthropic" in saved.json()["error"]
    assert cleared.status_code == 409


def test_anthropic_key_endpoint_rejects_invalid_value(client, monkeypatch):
    monkeypatch.setattr(appmod.runner_secrets, "_protect_with_dpapi",
                        lambda _value: pytest.fail("invalid key must not be protected"))

    response = client.post("/api/settings/anthropic", json={"api_key": "short"})

    assert response.status_code == 422
    assert response.json() == {"error": "Enter a valid single-line Anthropic API key."}


def test_anthropic_key_endpoint_clears_persistence(client, repo, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "clear-me")
    path = repo / ".runner" / "anthropic-key.dpapi"
    path.parent.mkdir(exist_ok=True)
    path.write_text("protected", encoding="utf-8")

    def clear():
        path.unlink(missing_ok=True)
        monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)

    _patch_store(monkeypatch, "anthropic", clear=clear)

    response = client.delete("/api/settings/anthropic")

    assert response.status_code == 200
    assert response.json() == {"configured": False, "persisted": False}
    health = client.get("/api/health").json()
    assert health["anthropic_key_configured"] is False
    assert health["anthropic_key_persisted"] is False


def test_anthropic_key_endpoint_hides_storage_failure(client, monkeypatch):
    def fail(_value):
        raise appmod.runner_secrets.SecretStorageError("sensitive diagnostics")

    _patch_store(monkeypatch, "anthropic", save=fail)

    response = client.post(
        "/api/settings/anthropic", json={"api_key": ANTHROPIC_TEST_KEY},
    )

    assert response.status_code == 500
    assert response.json() == {"error": "Could not protect the Anthropic key."}
    assert "sensitive diagnostics" not in response.text
    assert ANTHROPIC_TEST_KEY not in response.text


OPENAI_TEST_KEY = "fake-openai-test-secret-value"


def test_openai_key_endpoint_is_token_protected(client, monkeypatch):
    monkeypatch.setenv("BENCH_RUNNER_TOKEN", "pairing-secret")

    response = client.post("/api/settings/openai", json={"api_key": OPENAI_TEST_KEY})

    assert response.status_code == 401
    assert client.delete("/api/settings/openai").status_code == 401


def test_openai_key_endpoint_persists_without_echoing(client, repo, monkeypatch):
    captured = []

    def save(value):
        captured.append(value)
        monkeypatch.setenv("BLENDERBENCH_OPENAI_API_KEY", value)
        path = repo / ".runner" / "openai-key.dpapi"
        path.parent.mkdir(exist_ok=True)
        path.write_text("protected", encoding="utf-8")
        return path

    _patch_store(monkeypatch, "openai", save=save)

    response = client.post("/api/settings/openai", json={"api_key": OPENAI_TEST_KEY})

    assert response.status_code == 200
    assert response.json() == {"configured": True, "persisted": True}
    assert OPENAI_TEST_KEY not in response.text
    assert captured == [OPENAI_TEST_KEY]
    health = client.get("/api/health")
    assert OPENAI_TEST_KEY not in health.text
    assert health.json()["openai_key_configured"] is True
    assert health.json()["openai_key_persisted"] is True
    assert health.json()["anthropic_key_configured"] is False
    assert health.json()["openrouter_key_configured"] is False


def test_openai_key_endpoint_rejects_mutation_during_active_run(client, monkeypatch):
    appmod._CURRENT = appmod.Job(id="j1", task="smoke-cube", contestant="gpt-5.2")
    _patch_store(monkeypatch, "openai",
                 save=lambda _value: pytest.fail("secret store must not run"),
                 clear=lambda: pytest.fail("secret store must not run"))

    saved = client.post("/api/settings/openai", json={"api_key": OPENAI_TEST_KEY})
    cleared = client.delete("/api/settings/openai")

    assert saved.status_code == 409
    assert "OpenAI" in saved.json()["error"]
    assert cleared.status_code == 409


def test_openai_key_endpoint_rejects_invalid_value(client, monkeypatch):
    monkeypatch.setattr(appmod.runner_secrets, "_protect_with_dpapi",
                        lambda _value: pytest.fail("invalid key must not be protected"))

    response = client.post("/api/settings/openai", json={"api_key": "short"})

    assert response.status_code == 422
    assert response.json() == {"error": "Enter a valid single-line OpenAI API key."}


def test_openai_key_endpoint_clears_persistence(client, repo, monkeypatch):
    monkeypatch.setenv("BLENDERBENCH_OPENAI_API_KEY", "clear-me")
    path = repo / ".runner" / "openai-key.dpapi"
    path.parent.mkdir(exist_ok=True)
    path.write_text("protected", encoding="utf-8")

    def clear():
        path.unlink(missing_ok=True)
        monkeypatch.delenv("BLENDERBENCH_OPENAI_API_KEY", raising=False)

    _patch_store(monkeypatch, "openai", clear=clear)

    response = client.delete("/api/settings/openai")

    assert response.status_code == 200
    assert response.json() == {"configured": False, "persisted": False}
    health = client.get("/api/health").json()
    assert health["openai_key_configured"] is False
    assert health["openai_key_persisted"] is False


def test_openai_key_endpoint_hides_storage_failure(client, monkeypatch):
    def fail(_value):
        raise appmod.runner_secrets.SecretStorageError("sensitive diagnostics")

    _patch_store(monkeypatch, "openai", save=fail)

    response = client.post("/api/settings/openai", json={"api_key": OPENAI_TEST_KEY})

    assert response.status_code == 500
    assert response.json() == {"error": "Could not protect the OpenAI key."}
    assert "sensitive diagnostics" not in response.text
    assert OPENAI_TEST_KEY not in response.text


def test_unknown_provider_route_is_404_and_touches_no_store(client, monkeypatch):
    _patch_store(monkeypatch, "openrouter")
    for route in ("bogus", "OPENAI", "openai-x"):
        assert client.post(f"/api/settings/{route}",
                           json={"api_key": OPENAI_TEST_KEY}).status_code == 404
        assert client.delete(f"/api/settings/{route}").status_code == 404


def test_list_contestants(client):
    r = client.get("/api/contestants")
    assert r.status_code == 200
    data = r.json()
    slugs = [c["slug"] for c in data]
    # canonical identity: raw harness omitted from slugs
    assert slugs == ["sonnet-5", "gpt-5.2"]
    assert data[0]["vision"] is True
    assert data[0]["model"] == "anthropic/claude-sonnet-5"
    assert "harness" not in data[0]
    # The harness's routing answer travels with each contestant.
    assert [c["provider_route"] for c in data] == ["anthropic", "openai"]


def test_contestant_route_comes_from_the_harness_rule(client, repo):
    path = repo / "harness" / "contestants.yaml"
    path.write_text(path.read_text(encoding="utf-8")
                    + "  - slug: gpt-oss-120b\n    model: openai/gpt-oss-120b\n"
                      "  - slug: sonnet-beta\n    model: anthropic/claude-sonnet-5:beta\n",
                    encoding="utf-8")
    routes = {c["slug"]: c["provider_route"] for c in client.get("/api/contestants").json()}
    # OpenRouter-only ids and :variant suffixes stay on OpenRouter.
    assert routes["gpt-oss-120b"] == "openrouter"
    assert routes["sonnet-beta"] == "openrouter"
    assert routes["gpt-5.2"] == "openai"


def test_openrouter_only_openai_id_needs_the_openrouter_key(client, repo, monkeypatch):
    path = repo / "harness" / "contestants.yaml"
    path.write_text(path.read_text(encoding="utf-8")
                    + "  - slug: gpt-oss-120b\n    model: openai/gpt-oss-120b\n",
                    encoding="utf-8")
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    _set_provider_keys(monkeypatch, openrouter=False, anthropic=True, openai=True)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-oss-120b"})
    assert r.status_code == 400
    assert r.json()["missing_keys"][0]["route"] == "openrouter"
    _set_provider_keys(monkeypatch, openrouter=True, anthropic=False, openai=False)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-oss-120b"})
    assert r.status_code == 200, r.json()


def test_system_prompt_summary(client):
    response = client.get("/api/system-prompt")
    assert response.status_code == 200
    assert response.json() == {
        "id": "blender-bench",
        "title": "Blender-Bench competition prompt",
        "version": "v1",
        "categories": [{
            "category": "animation",
            "id": "animation",
            "title": "Animation addendum",
            "version": "v2",
        }],
    }


def test_add_contestant_appends(client, repo):
    body = {
        "slug": "glm-5.2/raw",
        "model": "z-ai/glm-5.2",
        "vision": False,
        "reasoning": {"effort": "high"},
    }
    r = client.post("/api/contestants", json=body)
    assert r.status_code == 200
    assert r.json()["slug"] == "glm-5.2"

    # Comment preserved, entry appended, and re-parseable.
    text = (repo / "harness" / "contestants.yaml").read_text(encoding="utf-8")
    assert "comment must survive appends" in text
    appended = text.split("glm-5.2")[-1]
    assert "harness:" not in appended
    parsed = yaml.safe_load(text)
    slugs = [c["slug"] for c in parsed["contestants"]]
    # new entries are written with the canonical slug
    assert slugs == ["sonnet-5/raw", "gpt-5.2/raw", "glm-5.2"]
    added = parsed["contestants"][-1]
    assert added["reasoning"] == {"effort": "high"}
    assert added["vision"] is False


def test_add_contestant_duplicate_409(client):
    body = {"slug": "sonnet-5/raw", "model": "x", "harness": "raw"}
    r = client.post("/api/contestants", json=body)
    assert r.status_code == 409


def test_delete_contestant_removes_entry(client, repo):
    r = client.delete("/api/contestants/gpt-5.2/raw")
    assert r.status_code == 200
    assert r.json() == {"deleted": "gpt-5.2"}

    text = (repo / "harness" / "contestants.yaml").read_text(encoding="utf-8")
    # Deleted entry gone; sibling + the seeded comment survive.
    assert "gpt-5.2/raw" not in text
    assert "sonnet-5/raw" in text
    assert "comment must survive appends" in text
    parsed = yaml.safe_load(text)
    slugs = [c["slug"] for c in parsed["contestants"]]
    assert slugs == ["sonnet-5/raw"]


def test_delete_contestant_unknown_404(client):
    r = client.delete("/api/contestants/ghost/raw")
    assert r.status_code == 404


def test_delete_contestant_with_slashes(client, repo):
    # A slug with multiple slashes round-trips through the {slug:path} route.
    add = client.post(
        "/api/contestants",
        json={
            "slug": "sonnet-5/raw/think-high",
            "model": "anthropic/claude-sonnet-5",
            "harness": "raw",
            "vision": True,
            "reasoning": {"effort": "high"},
        },
    )
    assert add.status_code == 200

    r = client.delete("/api/contestants/sonnet-5/raw/think-high")
    assert r.status_code == 200
    assert r.json() == {"deleted": "sonnet-5/think-high"}

    text = (repo / "harness" / "contestants.yaml").read_text(encoding="utf-8")
    assert "think-high" not in text
    parsed = yaml.safe_load(text)
    slugs = [c["slug"] for c in parsed["contestants"]]
    # Both original siblings remain; only the deep-slug entry is gone.
    assert slugs == ["sonnet-5/raw", "gpt-5.2/raw"]


def test_list_tasks(client):
    r = client.get("/api/tasks")
    assert r.status_code == 200
    data = r.json()
    ids = {t["id"] for t in data}
    assert ids == {"smoke-cube", "cabin-pond"}
    cube = next(t for t in data if t["id"] == "smoke-cube")
    assert cube["title"] == "A single cube"
    assert cube["rigidity"] == 5
    assert cube["difficulty"] == 1
    assert cube["budget_tool_calls"] == 5
    assert cube["prompt_version"] == "v1"
    pond = next(t for t in data if t["id"] == "cabin-pond")
    assert pond["budget_tool_calls"] == 50
    assert cube["modes"] == ["full", "oneshot"]
    assert cube["status"] == "active"
    # Chained steps are named so a distributed launch keeps them with their upstream.
    assert cube["depends_on"] is None


def test_list_runs_summary(client):
    r = client.get("/api/runs")
    assert r.status_code == 200
    runs = r.json()
    assert len(runs) == 1
    s = runs[0]
    assert s["run_id"] == FIXTURE_METRICS["run_id"]
    assert s["task"] == "smoke-cube"
    assert s["slug"] == "sonnet-5"  # normalized on read from legacy metrics
    assert s["mode"] == "full"
    assert s["rep"] == 1
    assert s["status"] == "ok"
    assert s["tool_calls"] == 4
    assert s["cost_usd"] == 0.0123
    assert s["cached_tokens"] == 512
    assert s["tokens_in"] == 8000
    assert s["tokens_out"] == 1500
    assert s["prompt_version"] == "v1"
    assert s["has_hero"] is True


def test_list_runs_skips_archive_dir(client, repo):
    # An archived run under runs/_archive/ must never surface in the operator
    # console: the archive is a web-only browse surface. The reserved _archive/
    # dir (holding a metrics-bearing archived run) is skipped wholesale.
    archived = (
        repo / "runs" / "_archive"
        / "old__sonnet-5-raw__r1__20250101-000000"
    )
    archived.mkdir(parents=True)
    (archived / "metrics.json").write_text(
        json.dumps({
            "task": "smoke-cube", "status": "ok", "slug": "sonnet-5/raw",
            "archived": {"reason": "prompt v2 — superseded by v3",
                         "at": "2026-07-20T00:00:00Z"},
        }),
        encoding="utf-8",
    )

    runs = client.get("/api/runs").json()
    ids = [s["run_id"] for s in runs]
    assert ids == [FIXTURE_METRICS["run_id"]]
    assert "_archive" not in ids
    assert not any(i.startswith("old__") for i in ids)


def test_get_run_detail(client):
    rid = FIXTURE_METRICS["run_id"]
    r = client.get(f"/api/runs/{rid}")
    assert r.status_code == 200
    data = r.json()
    assert data["metrics"]["status"] == "ok"
    assert data["artifacts"]["hero"] == f"/runs/{rid}/renders/hero.png"
    assert data["artifacts"]["turntable"] == [f"/runs/{rid}/renders/turn_00.png"]
    assert data["artifacts"]["glb"] == f"/runs/{rid}/scene.glb"
    assert data["artifacts"]["glb_preview"] == f"/runs/{rid}/scene.preview.glb"
    assert data["artifacts"]["video"] is None


def test_get_run_detail_derives_mode_for_legacy_metrics(client, repo):
    rid = FIXTURE_METRICS["run_id"]
    metrics = {**FIXTURE_METRICS, "harness": "oneshot"}
    metrics.pop("mode")
    (repo / "runs" / rid / "metrics.json").write_text(
        json.dumps(metrics), encoding="utf-8")

    data = client.get(f"/api/runs/{rid}").json()
    assert data["metrics"]["mode"] == "oneshot"
    assert data["metrics"]["rep"] == 1


def test_get_run_detail_includes_animation_video(client, repo):
    rid = FIXTURE_METRICS["run_id"]
    run_dir = repo / "runs" / rid
    metrics = {**FIXTURE_METRICS, "capture": {"video": "renders/animation.webm"}}
    (run_dir / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    (run_dir / "renders" / "animation.webm").write_bytes(b"webm fake")

    data = client.get(f"/api/runs/{rid}").json()
    assert data["artifacts"]["video"] == f"/runs/{rid}/renders/animation.webm"


def test_get_run_detail_includes_orbit_video(client, repo):
    rid = FIXTURE_METRICS["run_id"]
    run_dir = repo / "runs" / rid
    # Orbit lives one level deeper than the authored animation (capture.orbit.video).
    metrics = {**FIXTURE_METRICS, "capture": {"orbit": {"video": "renders/orbit.webm"}}}
    (run_dir / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    (run_dir / "renders" / "orbit.webm").write_bytes(b"webm fake")

    data = client.get(f"/api/runs/{rid}").json()
    assert data["artifacts"]["orbit_video"] == f"/runs/{rid}/renders/orbit.webm"
    # Distinct field from the authored-animation slot, which stays null here.
    assert data["artifacts"]["video"] is None


def test_get_run_detail_orbit_gated_on_missing_file(client, repo):
    rid = FIXTURE_METRICS["run_id"]
    run_dir = repo / "runs" / rid
    metrics = {**FIXTURE_METRICS, "capture": {"orbit": {"video": "renders/orbit.webm"}}}
    (run_dir / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    # Metrics point at an orbit render that is not on disk → gated to None.
    data = client.get(f"/api/runs/{rid}").json()
    assert data["artifacts"]["orbit_video"] is None


def test_get_run_detail_orbit_null_for_legacy_metrics(client, repo):
    rid = FIXTURE_METRICS["run_id"]
    run_dir = repo / "runs" / rid
    metrics = {**FIXTURE_METRICS, "capture": {"video": "renders/animation.webm"}}
    (run_dir / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    (run_dir / "renders" / "animation.webm").write_bytes(b"webm fake")
    # Capture predates orbit (no orbit key) → orbit_video is None, animation intact.
    data = client.get(f"/api/runs/{rid}").json()
    assert data["artifacts"]["orbit_video"] is None
    assert data["artifacts"]["video"] == f"/runs/{rid}/renders/animation.webm"
def test_get_run_detail_lists_mp4_twins_only_when_made(client, repo):
    rid = FIXTURE_METRICS["run_id"]
    run_dir = repo / "runs" / rid
    metrics = {**FIXTURE_METRICS, "capture": {"video": "renders/animation.webm", "orbit": {"video": "renders/orbit.webm"}}}
    (run_dir / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    (run_dir / "renders" / "animation.webm").write_bytes(b"webm fake")
    (run_dir / "renders" / "orbit.webm").write_bytes(b"webm fake")
    (run_dir / "renders" / "animation.mp4").write_bytes(b"mp4 fake")
    (run_dir / "renders" / "orbit.mp4").write_bytes(b"")  # a torn/empty twin is not offered

    data = client.get(f"/api/runs/{rid}").json()
    assert data["artifacts"]["video_mp4"] == f"/runs/{rid}/renders/animation.mp4"
    assert data["artifacts"]["orbit_video_mp4"] is None
    # served for download under the readable name, like the webm
    dl = client.get(f"/runs/{rid}/renders/animation.mp4?download=1")
    assert dl.status_code == 200 and "attachment" in dl.headers["content-disposition"]
    assert dl.headers["content-disposition"].count("__animation.mp4") >= 1


def test_serves_transcript_screenshot_sidecar(client, repo):
    # Sidecar screenshots (runs/<id>/screenshots/<name>.png) that new transcripts
    # reference by image_ref must be reachable through the same /runs/ static
    # mount that already serves renders — that is how the console UI resolves them.
    rid = FIXTURE_METRICS["run_id"]
    shots = repo / "runs" / rid / "screenshots"
    shots.mkdir(parents=True)
    (shots / "shot-abcdef.png").write_bytes(b"\x89PNG fake shot")

    res = client.get(f"/runs/{rid}/screenshots/shot-abcdef.png")
    assert res.status_code == 200
    assert res.content == b"\x89PNG fake shot"


def test_screenshot_mount_blocks_path_traversal(client, repo):
    # The static mount must not let a crafted screenshot name escape the runs
    # root and read an arbitrary repo file (e.g. the persisted openrouter key).
    # Percent-encoded separators so the client can't collapse the dot segments
    # before they reach the server's own containment check.
    rid = FIXTURE_METRICS["run_id"]
    (repo / "runs" / rid / "screenshots").mkdir(parents=True)
    sentinel = repo / "outside-runs-secret.txt"
    sentinel.write_text("fake-openrouter-should-never-leak", encoding="utf-8")

    res = client.get(
        f"/runs/{rid}/screenshots/..%2f..%2f..%2foutside-runs-secret.txt"
    )
    assert res.status_code != 200
    assert "should-never-leak" not in res.text


def test_get_run_unknown_404(client):
    r = client.get("/api/runs/does-not-exist")
    assert r.status_code == 404


def test_delete_run_removes_artifacts_and_publication(client, repo):
    rid = FIXTURE_METRICS["run_id"]
    assert client.put(f"/api/runs/{rid}/publication", json={"published": True}).status_code == 200

    r = client.delete(f"/api/runs/{rid}")
    assert r.status_code == 200
    assert r.json() == {"run_id": rid, "deleted": True}
    assert not (repo / "runs" / rid).exists()
    assert client.get("/api/runs").json() == []
    manifest = json.loads((repo / "data" / "published-runs.json").read_text(encoding="utf-8"))
    assert manifest["run_ids"] == []
    assert client.delete(f"/api/runs/{rid}").status_code == 404


def test_batch_delete_reports_partial_failures_and_updates_publication(client, repo):
    first = FIXTURE_METRICS["run_id"]
    second = "second-run"
    second_dir = repo / "runs" / second
    second_dir.mkdir()
    (second_dir / "metrics.json").write_text(
        json.dumps({**FIXTURE_METRICS, "run_id": second}), encoding="utf-8"
    )
    assert client.put(f"/api/runs/{first}/publication", json={"published": True}).status_code == 200

    r = client.post(
        "/api/runs/delete-batch",
        json={"run_ids": [first, second, first, "missing", "../unsafe"]},
    )

    assert r.status_code == 200
    assert r.json()["deleted"] == [first, second]
    assert r.json()["errors"] == {"missing": "unknown run", "../unsafe": "unknown run"}
    assert not (repo / "runs" / first).exists()
    assert not second_dir.exists()
    manifest = json.loads((repo / "data" / "published-runs.json").read_text(encoding="utf-8"))
    assert manifest["run_ids"] == []


def test_launch_run_without_api_key_400(client, repo, monkeypatch):
    _add_openrouter_contestant(repo)
    _set_provider_keys(monkeypatch, openrouter=False, anthropic=False, openai=False)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "glm-5.2/raw"})
    assert r.status_code == 400
    assert "OpenRouter API key" in r.json()["error"]
    assert "runner" in r.json()["error"]


def test_launch_openai_contestant_needs_the_openai_key_not_others(client, monkeypatch):
    # gpt-5.2 is openai/*: OpenRouter and Anthropic keys must not launch it.
    _set_provider_keys(monkeypatch, openrouter=True, anthropic=True, openai=False)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-5.2/raw"})
    assert r.status_code == 400
    body = r.json()
    assert ("OpenAI API key (BLENDERBENCH_OPENAI_API_KEY or OPENAI_API_KEY)"
            in body["error"])
    assert body["missing_keys"] == [
        {"route": "openai",
         "env_var": "BLENDERBENCH_OPENAI_API_KEY or OPENAI_API_KEY",
         "env_vars": ["BLENDERBENCH_OPENAI_API_KEY", "OPENAI_API_KEY"],
         "contestants": ["gpt-5.2"]},
    ]
    assert appmod._PENDING == []


@pytest.mark.parametrize("env_var", ["BLENDERBENCH_OPENAI_API_KEY", "OPENAI_API_KEY"])
def test_either_openai_variable_satisfies_gating_and_health(client, monkeypatch, env_var):
    monkeypatch.setenv(env_var, "fake-openai-test-key")
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-5.2"})
    assert r.status_code == 200, r.json()
    assert client.get("/api/health").json()["openai_key_configured"] is True


def test_blank_openai_bench_variable_is_not_a_key(client, monkeypatch):
    monkeypatch.setenv("BLENDERBENCH_OPENAI_API_KEY", " \t")
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-5.2"})
    assert r.status_code == 400
    assert client.get("/api/health").json()["openai_key_configured"] is False


def test_launch_run_requires_the_contestants_route_key_not_openrouter(
    client, monkeypatch
):
    # sonnet-5 is anthropic/*: an OpenRouter key alone must not launch it.
    _set_provider_keys(monkeypatch, openrouter=True, anthropic=False)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    assert r.status_code == 400
    body = r.json()
    # The error names both variables the Anthropic key may come from.
    assert ("Anthropic API key (BLENDERBENCH_ANTHROPIC_API_KEY or "
            "ANTHROPIC_API_KEY)") in body["error"]
    assert "sonnet-5" in body["error"]
    assert "runner" in body["error"]
    assert body["missing_keys"] == [
        {"route": "anthropic",
         "env_var": "BLENDERBENCH_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY",
         "env_vars": ["BLENDERBENCH_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"],
         "contestants": ["sonnet-5"]},
    ]
    assert appmod._PENDING == []


def test_launch_run_with_only_anthropic_key_enqueues_anthropic_contestant(
    client, repo, monkeypatch
):
    _add_openrouter_contestant(repo)
    _set_provider_keys(monkeypatch, openrouter=False, anthropic=True, openai=False)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5"})
    assert r.status_code == 200
    # ...while OpenRouter- and OpenAI-routed contestants are still rejected.
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "glm-5.2"})
    assert r.status_code == 400
    assert r.json()["missing_keys"][0]["env_var"] == "OPENROUTER_API_KEY"
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gpt-5.2"})
    assert r.status_code == 400
    assert r.json()["missing_keys"][0]["route"] == "openai"


def test_launch_run_unknown_contestant_reported_before_missing_key(client, monkeypatch):
    _set_provider_keys(monkeypatch, openrouter=False, anthropic=False)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "ghost"})
    assert r.status_code == 404


def test_launch_run_unknown_task_404(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    r = client.post("/api/runs", json={"task": "nope", "contestant": "sonnet-5/raw"})
    assert r.status_code == 404


def test_launch_run_rejects_unsupported_mode(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    r = client.post("/api/runs", json={
        "task": "smoke-cube", "contestant": "sonnet-5", "mode": "3d",
    })
    assert r.status_code == 400
    assert "does not support mode" in r.json()["error"]


def test_next_rep_increments_per_task_contestant_mode(client):
    assert appmod._next_rep("smoke-cube", "sonnet-5", "full") == 2
    assert appmod._next_rep("smoke-cube", "sonnet-5", "oneshot") == 1
    assert appmod._next_rep("cabin-pond", "sonnet-5", "full") == 1


def test_pending_jobs_reserve_distinct_reps(client):
    first = appmod._enqueue("smoke-cube", "sonnet-5", "full")
    second = appmod._enqueue("smoke-cube", "sonnet-5", "full")
    assert (first.rep, second.rep) == (2, 3)


def test_launch_run_enqueues_with_mode(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={
        "task": "smoke-cube", "contestant": "sonnet-5", "mode": "oneshot",
    })
    assert r.status_code == 200
    assert r.json()["mode"] == "oneshot"
    assert r.json()["rep"] == 1


def test_worker_dispatches_oneshot_mode(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    called = {}

    async def fake_oneshot(
            task, contestant, config, provider, rep=1, control=None,
            defer_post_steps=False):
        assert control is not None
        assert defer_post_steps is True  # the console queues bake/orbit/GLB as child jobs
        called.update(mode="oneshot", rep=rep)
        run_dir = repo / "runs" / f"fake-oneshot-r{rep}"
        run_dir.mkdir()
        (run_dir / "metrics.json").write_text(json.dumps({
            "task": task.id,
            "slug": contestant.slug,
            "mode": "oneshot",
            "rep": rep,
            "status": "ok",
            "errors": [],
        }), encoding="utf-8")
        return run_dir

    def fail_agentic(*args, **kwargs):
        raise AssertionError("agentic runner must not handle oneshot mode")

    monkeypatch.setattr(appmod, "run_once_oneshot", fake_oneshot)
    monkeypatch.setattr(appmod, "run_once", fail_agentic)
    response = client.post("/api/runs", json={
        "task": "smoke-cube", "contestant": "sonnet-5", "mode": "oneshot",
    })
    assert response.status_code == 200
    queue = _drain(client)
    assert queue["done"][0]["status"] == "ok"
    assert called == {"mode": "oneshot", "rep": 1}


def test_live_run_dir_matches_reserved_rep(client, repo):
    older = repo / "runs" / "smoke-cube__sonnet-5__r1__20260713-120000"
    wanted = repo / "runs" / "smoke-cube__sonnet-5__r2__20260713-120001"
    older.mkdir()
    wanted.mkdir()
    job = appmod.Job(
        id="j-test", task="smoke-cube", contestant="sonnet-5",
        mode="full", rep=2,
    )
    assert appmod._live_run_dir(job) == wanted


def _make_fake_run_once(repo, status="ok"):
    """Fast async fake for run_once: writes a minimal metrics.json into a fresh
    run dir and returns its Path, so the worker can read status without Blender."""
    counter = {"n": 0}

    async def _fake(
            task, contestant, config, provider, rep=1, mode="full",
            control=None, defer_post_steps=False):
        assert control is not None
        assert defer_post_steps is True
        counter["n"] += 1
        run_dir = repo / "runs" / f"fake__{task.id}__{counter['n']}"
        (run_dir / "renders").mkdir(parents=True, exist_ok=True)
        (run_dir / "metrics.json").write_text(
            json.dumps(
                {
                    "task": task.id,
                    "slug": contestant.slug,
                    "model": contestant.model,
                    "mode": mode,
                    "rep": rep,
                    "status": status,
                    "errors": [],
                }
            ),
            encoding="utf-8",
        )
        return run_dir

    return _fake


def _drain(client, timeout=5.0):
    """Poll the queue until the worker empties it (bounded)."""
    deadline = time.time() + timeout
    q = client.get("/api/queue").json()
    while time.time() < deadline:
        if q["counts"]["pending"] == 0 and q["counts"]["running"] == 0:
            return q
        time.sleep(0.02)
        q = client.get("/api/queue").json()
    return q


def test_launch_run_enqueues_single(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo))

    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] in ("pending", "running")
    assert body["task"] == "smoke-cube"
    assert body["contestant"] == "sonnet-5"
    assert body["id"]
    assert body["position"] >= 1

    q = _drain(client)
    assert q["counts"]["pending"] == 0
    assert len(q["done"]) == 1
    assert q["done"][0]["status"] == "ok"
    assert q["done"][0]["run_id"] is not None


def test_launch_run_second_enqueues_not_409(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)

    # First job never finishes so we can observe the second landing in queue.
    started = asyncio.Event()

    async def _blocking_run_once(task, contestant, config, provider, **kwargs):
        started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(appmod, "run_once", _blocking_run_once)

    r1 = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    assert r1.status_code == 200

    # Second POST must NOT 409 — it enqueues behind the running one.
    r2 = client.post("/api/runs", json={"task": "cabin-pond", "contestant": "gpt-5.2/raw"})
    assert r2.status_code == 200
    assert r2.json()["task"] == "cabin-pond"

    # Give the worker a moment to pick up job 1; job 2 should be pending.
    deadline = time.time() + 2.0
    q = client.get("/api/queue").json()
    while time.time() < deadline and q["running"] is None:
        time.sleep(0.02)
        q = client.get("/api/queue").json()
    assert q["running"] is not None
    assert q["running"]["task"] == "smoke-cube"
    assert q["counts"]["pending"] == 1
    assert q["pending"][0]["task"] == "cabin-pond"


def test_batch_enqueues_cross_product(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo))

    r = client.post(
        "/api/batch",
        json={
            "tasks": ["smoke-cube", "cabin-pond"],
            "contestants": ["sonnet-5/raw", "gpt-5.2/raw"],
        },
    )
    assert r.status_code == 200
    body = r.json()
    assert body["enqueued"] == 4
    pairs = {(j["contestant"], j["task"]) for j in body["jobs"]}
    assert pairs == {
        ("sonnet-5", "smoke-cube"),
        ("sonnet-5", "cabin-pond"),
        ("gpt-5.2", "smoke-cube"),
        ("gpt-5.2", "cabin-pond"),
    }
    # Contestant-major, task-minor order.
    order = [(j["contestant"], j["task"]) for j in body["jobs"]]
    assert order == [
        ("sonnet-5", "smoke-cube"),
        ("sonnet-5", "cabin-pond"),
        ("gpt-5.2", "smoke-cube"),
        ("gpt-5.2", "cabin-pond"),
    ]

    q = _drain(client)
    assert q["counts"]["pending"] == 0
    assert len(q["done"]) == 4
    assert all(j["status"] == "ok" for j in q["done"])


def test_batch_enqueues_for_mode(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/batch", json={
        "tasks": ["smoke-cube"],
        "contestants": ["sonnet-5", "gpt-5.2"],
        "mode": "oneshot",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["enqueued"] == 2
    assert all(job["mode"] == "oneshot" for job in body["jobs"])
    assert [job["rep"] for job in body["jobs"]] == [1, 1]


def test_batch_skips_unsupported_mode(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/batch", json={
        "tasks": ["smoke-cube"],
        "contestants": ["sonnet-5"],
        "mode": "3d",
    })
    assert r.status_code == 200
    assert r.json() == {
        "enqueued": 0,
        "jobs": [],
        "skipped": [{
            "task": "smoke-cube",
            "contestant": "sonnet-5",
            "reason": "unsupported",
        }],
    }


def test_batch_skip_completed_is_mode_scoped(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/batch", json={
        "tasks": ["smoke-cube"],
        "contestants": ["sonnet-5"],
        "mode": "oneshot",
        "skip_completed": True,
    })
    assert r.status_code == 200
    assert r.json()["enqueued"] == 1


def test_batch_rejects_unknown_mode(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    r = client.post("/api/batch", json={
        "tasks": ["smoke-cube"],
        "contestants": ["sonnet-5"],
        "mode": "turbo",
    })
    assert r.status_code == 400
    assert r.json()["error"] == "unknown mode: turbo"


def test_batch_empty_lists_400(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    r = client.post("/api/batch", json={"tasks": [], "contestants": ["sonnet-5/raw"]})
    assert r.status_code == 400
    r = client.post("/api/batch", json={"tasks": ["smoke-cube"], "contestants": []})
    assert r.status_code == 400


def test_batch_no_key_400(client, repo, monkeypatch):
    _add_openrouter_contestant(repo)
    _set_provider_keys(monkeypatch, openrouter=False, anthropic=False, openai=False)
    r = client.post(
        "/api/batch",
        json={"tasks": ["smoke-cube"],
              "contestants": ["sonnet-5/raw", "gpt-5.2", "glm-5.2"]},
    )
    assert r.status_code == 400
    body = r.json()
    assert "ANTHROPIC_API_KEY" in body["error"]
    assert "OPENAI_API_KEY" in body["error"]
    assert "OPENROUTER_API_KEY" in body["error"]
    assert body["missing_keys"] == [
        {"route": "anthropic",
         "env_var": "BLENDERBENCH_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY",
         "env_vars": ["BLENDERBENCH_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"],
         "contestants": ["sonnet-5"]},
        {"route": "openai",
         "env_var": "BLENDERBENCH_OPENAI_API_KEY or OPENAI_API_KEY",
         "env_vars": ["BLENDERBENCH_OPENAI_API_KEY", "OPENAI_API_KEY"],
         "contestants": ["gpt-5.2"]},
        {"route": "openrouter", "env_var": "OPENROUTER_API_KEY",
         "env_vars": ["OPENROUTER_API_KEY"], "contestants": ["glm-5.2"]},
    ]


def test_batch_with_any_contestant_missing_its_key_is_rejected_whole(
    client, monkeypatch
):
    _set_provider_keys(monkeypatch, openrouter=True, anthropic=False)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post(
        "/api/batch",
        json={"tasks": ["smoke-cube", "cabin-pond"],
              "contestants": ["gpt-5.2", "sonnet-5/raw", "sonnet-5"]},
    )
    assert r.status_code == 400
    body = r.json()
    assert body["missing_keys"] == [
        {"route": "anthropic",
         "env_var": "BLENDERBENCH_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY",
         "env_vars": ["BLENDERBENCH_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"],
         "contestants": ["sonnet-5"]},
    ]
    assert "OPENROUTER_API_KEY" not in body["error"]
    # Nothing is enqueued — not even the OpenRouter contestant's jobs.
    assert appmod._PENDING == []


@pytest.mark.parametrize("env_var", ["BLENDERBENCH_ANTHROPIC_API_KEY",
                                     "ANTHROPIC_API_KEY"])
def test_either_anthropic_variable_satisfies_gating_and_health(
    client, monkeypatch, env_var
):
    monkeypatch.setenv(env_var, "fake-anthropic-test-key")
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5"})
    assert r.status_code == 200, r.json()
    assert client.get("/api/health").json()["anthropic_key_configured"] is True


def test_blank_bench_variable_is_not_a_key(client, monkeypatch):
    monkeypatch.setenv("BLENDERBENCH_ANTHROPIC_API_KEY", "   ")
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5"})
    assert r.status_code == 400
    assert client.get("/api/health").json()["anthropic_key_configured"] is False


def test_batch_with_each_route_keyed_enqueues_both_routes(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post(
        "/api/batch",
        json={"tasks": ["smoke-cube"], "contestants": ["gpt-5.2", "sonnet-5"]},
    )
    assert r.status_code == 200
    assert r.json()["enqueued"] == 2


def test_batch_unknown_contestant_reported_before_missing_key(client, monkeypatch):
    _set_provider_keys(monkeypatch, openrouter=False, anthropic=False)
    r = client.post(
        "/api/batch",
        json={"tasks": ["smoke-cube"], "contestants": ["sonnet-5", "ghost"]},
    )
    assert r.status_code == 404
    assert r.json()["unknown_contestants"] == ["ghost"]


def test_worker_builds_provider_from_contestant_route(client, repo, monkeypatch):
    _add_openrouter_contestant(repo)
    _set_provider_keys(monkeypatch)
    seen = []
    fake = _make_fake_run_once(repo)

    async def recording_run_once(task, contestant, config, provider, **kwargs):
        seen.append(provider)
        return await fake(task, contestant, config, provider, **kwargs)

    monkeypatch.setattr(appmod, "run_once", recording_run_once)
    client.post("/api/batch", json={"tasks": ["smoke-cube"],
                                    "contestants": ["sonnet-5", "gpt-5.2", "glm-5.2"]})
    queue = _drain(client)

    assert [job["status"] for job in queue["done"]] == ["ok", "ok", "ok"]
    assert [(p.model, p.route) for p in seen] == [
        ("anthropic/claude-sonnet-5", "anthropic"),
        ("openai/gpt-5.2", "openai"),
        ("z-ai/glm-5.2", "openrouter"),
    ]


def test_refused_run_gets_its_own_job_status_and_keeps_the_queue_going(
    client, repo, monkeypatch
):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo, status="refused"))
    client.post("/api/batch", json={"tasks": ["smoke-cube"],
                                    "contestants": ["sonnet-5", "gpt-5.2"]})
    queue = _drain(client)

    # Both jobs ran: a refusal is a model result, never a queue-stopping fault.
    assert [job["status"] for job in queue["done"]] == ["refused", "refused"]
    assert queue["paused"] is None
    assert all(job["error"] for job in queue["done"])
    # The salvaged run is still listed for inspection, flagged as refused.
    listed = {r["run_id"]: r["status"] for r in client.get("/api/runs").json()}
    assert [listed[job["run_id"]] for job in queue["done"]] == ["refused", "refused"]


def test_publication_rejects_refused_runs(client, repo):
    run_id = "cabin-pond__sonnet-5__r1__20260713-121010"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    (run_dir / "metrics.json").write_text(
        json.dumps({**FIXTURE_METRICS, "run_id": run_id, "task": "cabin-pond",
                    "status": "refused"}),
        encoding="utf-8",
    )
    assert client.put(f"/api/runs/{run_id}/publication",
                      json={"published": True}).status_code == 409


def test_worker_reports_missing_route_key_without_falling_back(
    client, repo, monkeypatch
):
    # Key removed after enqueue (e.g. cleared from Eval Lab): the job fails
    # with the route's key named, and never runs on the OpenRouter key.
    _set_provider_keys(monkeypatch, openrouter=True, anthropic=False)
    monkeypatch.setattr(
        appmod, "run_once",
        lambda *a, **k: pytest.fail("run must not start without its key"),
    )
    job = appmod.Job(id="j-key", task="smoke-cube", contestant="sonnet-5", rep=1)

    asyncio.run(appmod._run_job(job, RunControl()))

    assert job.status == "error"
    assert "ANTHROPIC_API_KEY" in job.error
    assert "no fallback" in job.error
    assert BUILT_PROVIDERS == []
    # A missing key for one route must not pause the queue for the other route.
    assert appmod._is_queue_stopping_error(job.error) is False


def test_mcp_setup_failure_pauses_the_queue_with_an_actionable_reason():
    # A runner whose MCP server cannot start fails every eval the same way.
    headline = ("Blender MCP server failed to start on this runner: "
                "ModuleNotFoundError: No module named blmcp")
    job = appmod.Job(id="j-setup", task="smoke-cube", contestant="sonnet-5", rep=1)

    appmod._status_from_metrics(job, {
        "status": "setup_failed",
        "errors": [headline, "MCP server stderr (tail): Traceback ... blmcp"],
    })

    assert job.status == "error"
    assert job.error == headline  # one line a person can act on; stderr stays in metrics
    assert appmod._is_queue_stopping_error(job.error) is True


def test_blender_crash_does_not_pause_the_queue():
    # A model script that segfaults Blender is that run's outcome, not the runner's fault.
    job = appmod.Job(id="j-crash", task="smoke-cube", contestant="sonnet-5", rep=1)
    appmod._status_from_metrics(job, {
        "status": "crash",
        "errors": ["Blender crashed during tool call execute_blender_code: "
                   "Blender wrote a crash report (blender.crash.txt): "
                   "Exception: EXCEPTION_ACCESS_VIOLATION"],
    })
    assert job.status == "error"
    assert appmod._is_queue_stopping_error(job.error) is False


def test_batch_unknown_ids_404(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    r = client.post(
        "/api/batch",
        json={"tasks": ["smoke-cube", "nope"], "contestants": ["sonnet-5/raw", "ghost"]},
    )
    assert r.status_code == 404
    body = r.json()
    assert body["unknown_tasks"] == ["nope"]
    assert body["unknown_contestants"] == ["ghost"]


def test_run_unknown_contestant_404(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "ghost"})
    assert r.status_code == 404


def test_queue_shape_and_counts(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo))

    client.post(
        "/api/batch",
        json={"tasks": ["smoke-cube"], "contestants": ["sonnet-5/raw", "gpt-5.2/raw"]},
    )
    q = _drain(client)
    assert set(q.keys()) == {"running", "running_jobs", "pending", "done", "paused", "counts", "quiet_hours"}
    assert set(q["counts"].keys()) == {"pending", "done", "running", "total", "by_class"}
    assert q["counts"]["by_class"]["eval"] == {"pending": 0, "running": 0}
    assert q["running"] is None
    assert q["counts"]["pending"] == 0
    assert q["counts"]["done"] == 2
    assert q["counts"]["total"] == 2


def test_running_job_reports_live_transcript_progress(client, repo):
    run_id = "smoke-cube__sonnet-5__r1__20990101-000000"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    events = [
        {"type": "llm_call", "response": {"tokens_in": 1000, "tokens_out": 200, "cost_usd": 0.0125}},
        {"type": "tool_call", "name": "execute_blender_code"},
        {"type": "tool_result", "name": "execute_blender_code"},
        {"type": "llm_call", "response": {"tokens_in": 1200, "tokens_out": 300, "cost_usd": 0.02}},
        {"type": "tool_call", "name": "get_screenshot_of_window_as_image"},
    ]
    (run_dir / "transcript.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8"
    )
    appmod._CURRENT = appmod.Job(
        id="j-live",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    running = client.get("/api/queue").json()["running"]

    assert running["run_id"] == run_id
    assert running["progress"]["activity"] == "Running get_screenshot_of_window_as_image"
    assert running["progress"]["current_tool"] == "get_screenshot_of_window_as_image"
    assert running["progress"]["tool_calls"] == 2
    assert running["progress"]["tool_call_budget"] == 5
    assert running["progress"]["llm_calls"] == 2
    assert running["progress"]["tokens_in"] == 2200
    assert running["progress"]["tokens_out"] == 500
    assert running["progress"]["cost_usd"] == 0.0325
    assert running["progress"]["cost_unknown"] is False
    assert running["progress"]["elapsed_s"] >= 0


def test_live_cost_becomes_unknown_not_low_after_an_unpriced_call(client, repo):
    # An unpriced call that used tokens (e.g. an anthropic model missing from
    # the price table) must not leave a silently low running total.
    run_id = "smoke-cube__sonnet-5__r1__20990101-000000"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    events = [
        {"type": "llm_call", "response": {"tokens_in": 1000, "tokens_out": 200, "cost_usd": 0.0125}},
        {"type": "llm_call", "response": {"tokens_in": 1200, "tokens_out": 300, "cost_usd": None}},
        {"type": "llm_call", "response": {"tokens_in": 1300, "tokens_out": 100, "cost_usd": 0.02}},
        # A call that reported nothing billable does not poison the total.
        {"type": "llm_call", "response": {"tokens_in": None, "tokens_out": None, "cost_usd": None}},
    ]
    assert_unknown_total(client, repo, events)


def test_live_total_unknown_after_a_billed_call_without_usage(client, repo):
    # Review M1: the provider flags a completed call that reported no usage.
    events = [
        {"type": "llm_call", "response": {"tokens_in": 1000, "tokens_out": 200, "cost_usd": 0.0125}},
        {"type": "llm_call", "response": {"tokens_in": None, "tokens_out": None,
                                          "cost_usd": None, "cost_unknown": True}},
    ]
    assert_unknown_total(client, repo, events, tokens_in=1000)


def assert_unknown_total(client, repo, events, tokens_in=3500):
    run_id = "smoke-cube__sonnet-5__r1__20990101-000000"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / "transcript.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8"
    )
    appmod._CURRENT = appmod.Job(
        id="j-live", task="smoke-cube", contestant="sonnet-5", status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["cost_usd"] is None
    assert progress["cost_unknown"] is True
    assert progress["tokens_in"] == tokens_in


@pytest.mark.parametrize("error", [
    # Exactly what a failed anthropic run puts in job.error (from metrics).
    "provider call failed: HTTP 402 billing_error: Your credit balance is too low",
    "provider call failed: HTTP 403 permission_error: This API key does not have "
    "access to the requested model",
    "provider call failed: HTTP 401 authentication_error: invalid x-api-key",
    "provider call failed: HTTP 400 invalid_request_error: You have reached your specified "
    "API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.",
])
def test_anthropic_account_failures_pause_the_queue(error):
    assert appmod._is_queue_stopping_error(error) is True


@pytest.mark.parametrize("error", [
    # Exactly what a failed openai run puts in job.error (from metrics).
    "provider call failed: HTTP 429 insufficient_quota: You exceeded your current quota",
    "provider call failed: HTTP 429 insufficient_quota credit_balance_exhausted: "
    "Your organization has no prepaid credits remaining.",
    "provider call failed: HTTP 429 insufficient_quota project_spend_limit_exceeded: "
    "Your project reached its spend limit.",
    "provider call failed: HTTP 401 invalid_request_error invalid_api_key: "
    "Incorrect API key provided",
])
def test_openai_account_failures_pause_the_queue(error):
    assert appmod._is_queue_stopping_error(error) is True


def test_transient_openai_failures_do_not_pause_the_queue():
    assert appmod._is_queue_stopping_error(
        "provider call failed: OpenAI failed after 5 attempts: HTTP 429 requests "
        "rate_limit_exceeded: Rate limit reached for requests") is False


def test_transient_anthropic_failures_do_not_pause_the_queue():
    assert appmod._is_queue_stopping_error(
        "provider call failed: Anthropic failed after 5 attempts: HTTP 529 "
        "overloaded_error: Overloaded") is False


def test_running_job_reports_capture_frames_and_stage(client, repo):
    (repo / "tasks" / "tower.md").write_text(
        """\
id: tower
title: Tower
category: geonodes
difficulty: 3
capture: geonodes
geonodes: {params: [Floors, Taper]}
---
Build a procedural tower.
""",
        encoding="utf-8",
    )
    run_id = "tower__sonnet-5__r1__20990101-000000"
    run_dir = repo / "runs" / run_id
    floors = run_dir / "renders" / "sweep_floors"
    floors.mkdir(parents=True)
    (run_dir / "scene.blend").write_bytes(b"blend")
    (run_dir / "renders" / "hero.png").write_bytes(b"png")
    for index in range(1, 7):
        (floors / f"frame_{index:04d}.png").write_bytes(b"png")
    (run_dir / "transcript.jsonl").write_text(
        json.dumps({"type": "status", "status": "ok"}) + "\n",
        encoding="utf-8",
    )
    appmod._CURRENT = appmod.Job(
        id="j-capture",
        task="tower",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["phase"] == "capture"
    assert progress["capture_stage"] == "geonodes_sweep"
    assert progress["activity"] == "Rendering Floors sweep 7/48"
    assert progress["capture_completed"] == 7
    assert progress["capture_total"] == 102  # a scene task exports no GLB, so no GLB step to wait for
    assert progress["capture_percent"] == 6.9
    assert progress["last_output_iso"] is not None
    assert progress["idle_s"] >= 0


def test_capture_panel_suppressed_during_conversation_even_with_renders_dir(client, repo):
    # renders/ is created at run START (RunDir.__init__), so its bare existence
    # must not activate the capture panel while the model is still conversing.
    run_id = "smoke-cube__sonnet-5__r1__20990101-000010"
    run_dir = repo / "runs" / run_id
    (run_dir / "renders").mkdir(parents=True)
    events = [
        {"type": "llm_call", "response": {"tokens_in": 1000, "tokens_out": 200, "cost_usd": 0.01}},
        {"type": "tool_call", "name": "execute_blender_code"},
    ]
    (run_dir / "transcript.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8"
    )
    appmod._CURRENT = appmod.Job(
        id="j-conversation",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["capture_total"] is None
    assert progress["capture_completed"] is None
    assert progress["capture_stage"] is None
    assert progress["phase"] != "capture"
    assert progress["activity"] != "Rendering hero image"
    assert progress["activity"] == "Running execute_blender_code"


def test_waiting_on_model_activity_reports_elapsed_while_call_in_flight(client, repo):
    # llm_call events are only written on completion, so a model thinking for
    # minutes leaves the transcript frozen on the previous tool_result.
    run_id = "smoke-cube__sonnet-5__r1__20990101-000011"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    past = (datetime.now(timezone.utc) - timedelta(seconds=200)).isoformat()
    events = [
        {"ts": past, "type": "llm_call", "response": {"tokens_in": 100, "tokens_out": 20, "cost_usd": 0.01}},
        {"ts": past, "type": "tool_call", "name": "execute_blender_code"},
        {"ts": past, "type": "tool_result", "name": "execute_blender_code"},
    ]
    (run_dir / "transcript.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8"
    )
    appmod._CURRENT = appmod.Job(
        id="j-waiting",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Waiting on model response"
    assert progress["waiting_on_model_s"] is not None
    assert progress["waiting_on_model_s"] >= 180
    assert progress["phase"] == "modeling"
    assert progress["capture_total"] is None


def _stream_waiting_job(repo, run_id, stream_file):
    """A running job whose transcript is frozen mid-call, with an optional
    stream_progress.json payload (dict → json, str → raw, None → no file)."""
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    past = (datetime.now(timezone.utc) - timedelta(seconds=200)).isoformat()
    (run_dir / "transcript.jsonl").write_text(
        json.dumps({"ts": past, "type": "tool_result",
                    "name": "execute_blender_code"}) + "\n",
        encoding="utf-8",
    )
    if stream_file is not None:
        text = stream_file if isinstance(stream_file, str) else json.dumps(stream_file)
        (run_dir / "stream_progress.json").write_text(text, encoding="utf-8")
    appmod._CURRENT = appmod.Job(
        id="j-stream",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )
    return past


def test_fresh_stream_progress_reports_streaming_activity_and_tokens(client, repo):
    started = _stream_waiting_job(
        repo, "smoke-cube__sonnet-5__r1__20990101-000021",
        {"updated_at": datetime.now(timezone.utc).isoformat(),
         "tokens_out": 1234, "chunks": 57, "started_at": None},
    )
    assert started  # transcript event is in the past

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Streaming model response"
    assert progress["streaming_tokens_out"] == 1234
    # The wait is still measured from the last transcript event.
    assert progress["waiting_on_model_s"] >= 180


def test_stale_stream_progress_falls_back_to_waiting(client, repo):
    # A file older than the 30s staleness window is a crashed call, not a live
    # stream — it must not mask the honest waiting state.
    _stream_waiting_job(
        repo, "smoke-cube__sonnet-5__r1__20990101-000022",
        {"updated_at": (datetime.now(timezone.utc) - timedelta(seconds=60)).isoformat(),
         "tokens_out": 999, "chunks": 5, "started_at": None},
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Waiting on model response"
    assert progress["streaming_tokens_out"] is None


def test_stream_progress_older_than_last_event_falls_back_to_waiting(client, repo):
    run_id = "smoke-cube__sonnet-5__r1__20990101-000023"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    recent = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
    (run_dir / "transcript.jsonl").write_text(
        json.dumps({"ts": recent, "type": "tool_result",
                    "name": "execute_blender_code"}) + "\n",
        encoding="utf-8",
    )
    # Fresh vs. now, but predates the newest transcript event → not a live stream.
    (run_dir / "stream_progress.json").write_text(
        json.dumps({"updated_at": (datetime.now(timezone.utc)
                                   - timedelta(seconds=10)).isoformat(),
                    "tokens_out": 7, "chunks": 1, "started_at": None}),
        encoding="utf-8",
    )
    appmod._CURRENT = appmod.Job(
        id="j-stream-old", task="smoke-cube", contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Waiting on model response"
    assert progress["streaming_tokens_out"] is None


def test_malformed_stream_progress_is_ignored(client, repo):
    _stream_waiting_job(
        repo, "smoke-cube__sonnet-5__r1__20990101-000024", "{not json")

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Waiting on model response"
    assert progress["streaming_tokens_out"] is None


def test_fresh_stream_progress_surfaces_estimate_when_no_real_count(client, repo):
    # Before a usage frame arrives, tokens_out is null and the estimate is what
    # the console shows ("≈N tok").
    _stream_waiting_job(
        repo, "smoke-cube__sonnet-5__r1__20990101-000025",
        {"updated_at": datetime.now(timezone.utc).isoformat(),
         "tokens_out": None, "tokens_estimate": 512, "chunks": 40,
         "started_at": None},
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Streaming model response"
    assert progress["streaming_tokens_out"] is None
    assert progress["streaming_tokens_est"] == 512


def test_naive_stream_progress_timestamp_falls_back_without_500(client, repo):
    # A tz-naive updated_at must be treated as malformed, not raise a 500 at the
    # aware-minus-naive subtraction.
    _stream_waiting_job(
        repo, "smoke-cube__sonnet-5__r1__20990101-000026",
        {"updated_at": datetime.now().isoformat(),  # naive on purpose
         "tokens_out": None, "tokens_estimate": 5, "chunks": 1,
         "started_at": None},
    )

    resp = client.get("/api/queue")

    assert resp.status_code == 200
    progress = resp.json()["running"]["progress"]
    assert progress["activity"] == "Waiting on model response"
    assert progress["streaming_tokens_est"] is None


def test_waiting_on_model_activity_after_vision_image_event(client, repo):
    # Vision contestants (most of the roster) get a trailing "image" event after
    # the tool_result, so THAT is the newest event during the model-think gap.
    run_id = "smoke-cube__sonnet-5__r1__20990101-000014"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    past = (datetime.now(timezone.utc) - timedelta(seconds=200)).isoformat()
    events = [
        {"ts": past, "type": "tool_call", "name": "get_screenshot_of_window_as_image"},
        {"ts": past, "type": "tool_result", "name": "get_screenshot_of_window_as_image"},
        {"ts": past, "type": "image", "tool": "get_screenshot_of_window_as_image"},
    ]
    (run_dir / "transcript.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8"
    )
    appmod._CURRENT = appmod.Job(
        id="j-vision-wait",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Waiting on model response"
    assert progress["waiting_on_model_s"] >= 180
    assert progress["phase"] == "modeling"


def test_waiting_on_model_activity_before_first_response(client, repo):
    # Before the first llm_call completes the newest events are the system/user
    # prompts; that window must read as waiting, not "Starting Blender".
    run_id = "smoke-cube__sonnet-5__r1__20990101-000012"
    run_dir = repo / "runs" / run_id
    run_dir.mkdir(parents=True)
    past = (datetime.now(timezone.utc) - timedelta(seconds=90)).isoformat()
    events = [
        {"ts": past, "type": "system_prompt", "text": "sys"},
        {"ts": past, "type": "user", "text": "build a cube"},
    ]
    (run_dir / "transcript.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8"
    )
    appmod._CURRENT = appmod.Job(
        id="j-first-wait",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["activity"] == "Waiting on model response"
    assert progress["waiting_on_model_s"] >= 60
    assert progress["llm_calls"] == 0


def test_capture_progress_active_does_not_leak_waiting_activity(client, repo):
    # Once scene.blend exists capture is genuinely underway: the artifact-derived
    # heartbeat wins and no "waiting on model" state leaks through.
    run_id = "smoke-cube__sonnet-5__r1__20990101-000013"
    run_dir = repo / "runs" / run_id
    (run_dir / "renders").mkdir(parents=True)
    (run_dir / "scene.blend").write_bytes(b"blend")
    (run_dir / "renders" / "hero.png").write_bytes(b"png")
    past = (datetime.now(timezone.utc) - timedelta(seconds=200)).isoformat()
    (run_dir / "transcript.jsonl").write_text(
        json.dumps({"ts": past, "type": "status", "status": "ok"}) + "\n",
        encoding="utf-8",
    )
    appmod._CURRENT = appmod.Job(
        id="j-capture-active",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["phase"] == "capture"
    assert progress["capture_completed"] >= 1
    assert progress["capture_total"] >= 1
    assert progress["waiting_on_model_s"] is None
    assert progress["activity"] != "Waiting on model response"


def test_run_files_manifest_lists_all_files_with_hashes(client, repo):
    import hashlib

    run_id = FIXTURE_METRICS["run_id"]

    manifest = client.get(f"/api/runs/{run_id}/files").json()

    paths = {entry["path"]: entry for entry in manifest["files"]}
    assert manifest["run_id"] == run_id
    assert set(paths) == {
        "metrics.json", "renders/hero.png", "renders/turn_00.png",
        "scene.glb", "scene.preview.glb",
    }
    hero = paths["renders/hero.png"]
    assert hero["bytes"] == len(b"\x89PNG fake")
    assert hero["sha256"] == hashlib.sha256(b"\x89PNG fake").hexdigest()
    assert manifest["total_bytes"] == sum(e["bytes"] for e in manifest["files"])


def test_run_files_manifest_never_lists_model_ply_or_datasets(client, repo):
    run_id = FIXTURE_METRICS["run_id"]
    splat = repo / "runs" / run_id / "splat"
    (splat / "lod" / "0_0").mkdir(parents=True)
    (splat / "dataset" / "images").mkdir(parents=True)
    for rel in ("lod/lod-meta.json", "lod/0_0/meta.json", "views.json", "status.json", "sky_equirect.png",
                "model.ply", "dataset/images/view_0000.png"):
        (splat / rel).write_bytes(b"x")

    paths = {e["path"] for e in client.get(f"/api/runs/{run_id}/files").json()["files"]}

    assert {"splat/lod/lod-meta.json", "splat/lod/0_0/meta.json", "splat/views.json",
            "splat/status.json", "splat/sky_equirect.png"} <= paths
    assert not any(p.startswith("splat/") and ("model.ply" in p or "dataset" in p) for p in paths)


def test_run_files_manifest_requires_completed_run(client, repo):
    incomplete = repo / "runs" / "half-done__m__r1__20990101-000000"
    (incomplete / "renders").mkdir(parents=True)
    (incomplete / "renders" / "hero.png").write_bytes(b"png")

    assert client.get("/api/runs/half-done__m__r1__20990101-000000/files").status_code == 404
    assert client.get("/api/runs/no-such-run/files").status_code == 404


def test_capture_progress_survives_missing_transcript(client, repo):
    run_id = "smoke-cube__sonnet-5__r1__20990101-000001"
    run_dir = repo / "runs" / run_id
    (run_dir / "renders").mkdir(parents=True)
    (run_dir / "scene.blend").write_bytes(b"blend")
    (run_dir / "renders" / "hero.png").write_bytes(b"png")
    appmod._CURRENT = appmod.Job(
        id="j-no-transcript",
        task="smoke-cube",
        contestant="sonnet-5",
        status="running",
        enqueued_iso=datetime.now(timezone.utc).isoformat(),
        started_iso=datetime.now(timezone.utc).isoformat(),
    )

    progress = client.get("/api/queue").json()["running"]["progress"]

    assert progress["phase"] == "capture"
    assert progress["capture_completed"] >= 1
    assert progress["capture_total"] >= 1
    assert progress["last_output_iso"] is not None


def test_remove_one_pending_job_preserves_fifo(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    response = client.post("/api/batch", json={
        "tasks": ["smoke-cube", "cabin-pond"],
        "contestants": ["sonnet-5"],
    })
    jobs = response.json()["jobs"]

    removed = client.delete(f"/api/queue/pending/{jobs[0]['id']}")

    assert removed.status_code == 200
    assert removed.json()["removed"]["id"] == jobs[0]["id"]
    queue = client.get("/api/queue").json()
    assert [job["id"] for job in queue["pending"]] == [jobs[1]["id"]]
    assert client.delete("/api/queue/pending/missing").status_code == 404


def test_manual_pause_finishes_current_then_resume_drains_pending(
        client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    release = threading.Event()
    calls = {"count": 0}

    async def controlled_run(task, contestant, config, provider, **kwargs):
        calls["count"] += 1
        if calls["count"] == 1:
            await asyncio.to_thread(release.wait, 2)
        run_dir = repo / "runs" / f"manual-pause-{calls['count']}"
        run_dir.mkdir(parents=True)
        (run_dir / "metrics.json").write_text(json.dumps({
            "task": task.id,
            "slug": contestant.slug,
            "model": contestant.model,
            "status": "ok",
            "errors": [],
        }), encoding="utf-8")
        return run_dir

    monkeypatch.setattr(appmod, "run_once", controlled_run)
    client.post("/api/batch", json={
        "tasks": ["smoke-cube", "cabin-pond"],
        "contestants": ["sonnet-5"],
    })
    deadline = time.time() + 2
    queue = client.get("/api/queue").json()
    while time.time() < deadline and queue["running"] is None:
        time.sleep(0.02)
        queue = client.get("/api/queue").json()

    paused = client.post("/api/queue/pause")
    assert paused.status_code == 200
    assert paused.json()["after_current"] is True
    release.set()
    deadline = time.time() + 2
    while time.time() < deadline:
        queue = client.get("/api/queue").json()
        if queue["running"] is None:
            break
        time.sleep(0.02)

    assert queue["paused"]["kind"] == "manual"
    assert queue["paused"]["after_current"] is False
    assert queue["counts"]["pending"] == 1
    assert calls["count"] == 1

    resumed = client.post("/api/queue/resume")
    assert resumed.status_code == 200
    queue = _drain(client)
    assert queue["pending"] == []
    assert queue["paused"] is None
    assert calls["count"] == 2


def test_terminal_key_limit_pauses_queue_and_resume_preserves_pending(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    calls = {"count": 0}

    async def _quota_then_ok(task, contestant, config, provider, **kwargs):
        calls["count"] += 1
        run_dir = repo / "runs" / f"quota-run-{calls['count']}"
        run_dir.mkdir(parents=True)
        failed = calls["count"] == 1
        (run_dir / "metrics.json").write_text(
            json.dumps({
                "task": task.id,
                "slug": contestant.slug,
                "model": contestant.model,
                "status": "error" if failed else "ok",
                "errors": [
                    'HTTP 403: {"error":{"message":"Key limit exceeded (monthly limit)."}}'
                ] if failed else [],
            }),
            encoding="utf-8",
        )
        return run_dir

    monkeypatch.setattr(appmod, "run_once", _quota_then_ok)
    r = client.post(
        "/api/batch",
        json={
            "tasks": ["smoke-cube", "cabin-pond"],
            "contestants": ["sonnet-5/raw", "gpt-5.2/raw"],
        },
    )
    assert r.status_code == 200

    deadline = time.time() + 2.0
    q = client.get("/api/queue").json()
    while time.time() < deadline and q["paused"] is None:
        time.sleep(0.02)
        q = client.get("/api/queue").json()
    assert q["paused"] is not None
    assert "Key limit exceeded" in q["paused"]["reason"]
    assert q["counts"]["pending"] == 3
    assert len(q["done"]) == 1
    assert calls["count"] == 1

    resumed = client.post("/api/queue/resume")
    assert resumed.status_code == 200
    assert resumed.json() == {"resumed": True, "pending": 3}
    q = _drain(client)
    assert q["paused"] is None
    assert q["counts"]["pending"] == 0
    assert len(q["done"]) == 4
    assert calls["count"] == 4


def test_queue_clear_removes_pending_only(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)

    async def _blocking_run_once(task, contestant, config, provider, **kwargs):
        await asyncio.Event().wait()

    monkeypatch.setattr(appmod, "run_once", _blocking_run_once)

    client.post(
        "/api/batch",
        json={
            "tasks": ["smoke-cube", "cabin-pond"],
            "contestants": ["sonnet-5/raw", "gpt-5.2/raw"],
        },
    )
    # Wait until the worker is running one job; the rest are pending.
    deadline = time.time() + 2.0
    q = client.get("/api/queue").json()
    while time.time() < deadline and q["running"] is None:
        time.sleep(0.02)
        q = client.get("/api/queue").json()
    assert q["running"] is not None
    assert q["counts"]["pending"] == 3

    r = client.post("/api/queue/clear")
    assert r.status_code == 200
    assert r.json()["removed"] == 3
    q2 = client.get("/api/queue").json()
    assert q2["counts"]["pending"] == 0
    # Running job untouched.
    assert q2["running"] is not None


def test_cancel_current_returns_409_when_queue_is_idle(client):
    response = client.post("/api/queue/cancel")

    assert response.status_code == 409
    assert "no cancellable active job" in response.json()["error"].lower()


def test_cancel_current_preserves_fifo_and_records_cancelled(
        client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    calls = {"count": 0, "kills": 0}

    async def controlled_run_once(
            task, contestant, config, provider, *, control=None, **kwargs):
        assert control is not None
        calls["count"] += 1
        sequence = calls["count"]
        run_dir = repo / "runs" / f"controlled-{sequence}"
        run_dir.mkdir(parents=True)
        if sequence == 1:
            control.bind_terminator(
                lambda: calls.__setitem__("kills", calls["kills"] + 1) or True
            )
            await control.wait_stopped()
            status, errors = "cancelled", ["run cancelled by operator"]
        else:
            status, errors = "ok", []
        (run_dir / "metrics.json").write_text(json.dumps({
            "task": task.id,
            "slug": contestant.slug,
            "model": contestant.model,
            "status": status,
            "errors": errors,
        }), encoding="utf-8")
        return run_dir

    monkeypatch.setattr(appmod, "run_once", controlled_run_once)
    response = client.post("/api/batch", json={
        "tasks": ["smoke-cube", "cabin-pond"],
        "contestants": ["sonnet-5"],
    })
    assert response.status_code == 200

    deadline = time.time() + 2
    queue = client.get("/api/queue").json()
    while time.time() < deadline and (
        queue["running"] is None or not queue["running"].get("cancellable")
    ):
        time.sleep(0.02)
        queue = client.get("/api/queue").json()
    assert queue["running"]["task"] == "smoke-cube"
    assert queue["running"]["cancellable"] is True
    assert queue["counts"]["pending"] == 1

    cancelled = client.post("/api/queue/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["job_id"] == queue["running"]["id"]
    assert cancelled.json()["accepted"] is True

    queue = _drain(client)
    assert [job["status"] for job in queue["done"]] == ["cancelled", "ok"]
    assert [job["task"] for job in queue["done"]] == [
        "smoke-cube", "cabin-pond",
    ]
    assert calls == {"count": 2, "kills": 1}


def test_blender_cleanup_failure_pauses_and_preserves_pending(
        client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    calls = {"count": 0}

    async def cleanup_failure(task, contestant, config, provider, **kwargs):
        calls["count"] += 1
        run_dir = repo / "runs" / f"cleanup-{calls['count']}"
        run_dir.mkdir(parents=True)
        (run_dir / "metrics.json").write_text(json.dumps({
            "task": task.id,
            "slug": contestant.slug,
            "model": contestant.model,
            "status": "ok",
            "errors": [
                "Blender cleanup failed: process or MCP port still active"
            ],
        }), encoding="utf-8")
        return run_dir

    monkeypatch.setattr(appmod, "run_once", cleanup_failure)
    client.post("/api/batch", json={
        "tasks": ["smoke-cube", "cabin-pond"],
        "contestants": ["sonnet-5"],
    })

    deadline = time.time() + 2
    queue = client.get("/api/queue").json()
    while time.time() < deadline and queue["paused"] is None:
        time.sleep(0.02)
        queue = client.get("/api/queue").json()

    assert queue["paused"] is not None
    assert "Blender cleanup failed" in queue["paused"]["reason"]
    assert queue["counts"]["pending"] == 1
    assert calls["count"] == 1


def test_cancelled_mcp_transport_terminalizes_job_and_pauses_fifo(
        client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    calls = {"count": 0, "kills": 0}

    async def cancelled_then_ok(
            task, contestant, config, provider, *, control=None, **kwargs):
        calls["count"] += 1
        if calls["count"] == 1:
            control.bind_terminator(
                lambda: calls.__setitem__("kills", calls["kills"] + 1) or True
            )
            raise asyncio.CancelledError("lost Blender MCP response")
        run_dir = repo / "runs" / "after-cancel"
        run_dir.mkdir(parents=True)
        (run_dir / "metrics.json").write_text(json.dumps({
            "task": task.id,
            "slug": contestant.slug,
            "model": contestant.model,
            "status": "ok",
            "errors": [],
        }), encoding="utf-8")
        return run_dir

    monkeypatch.setattr(appmod, "run_once", cancelled_then_ok)
    client.post("/api/batch", json={
        "tasks": ["smoke-cube", "cabin-pond"],
        "contestants": ["sonnet-5"],
    })

    deadline = time.time() + 2
    queue = client.get("/api/queue").json()
    while time.time() < deadline and queue["paused"] is None:
        time.sleep(0.02)
        queue = client.get("/api/queue").json()

    assert [job["status"] for job in queue["done"]] == ["error"]
    assert "transport was cancelled unexpectedly" in queue["done"][0]["error"]
    assert [job["task"] for job in queue["pending"]] == ["cabin-pond"]
    assert queue["running"] is None
    assert queue["paused"]["kind"] == "error"
    assert calls == {"count": 1, "kills": 1}


def test_worker_processes_multiple_serially(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo))

    client.post(
        "/api/batch",
        json={
            "tasks": ["smoke-cube", "cabin-pond"],
            "contestants": ["sonnet-5/raw", "gpt-5.2/raw"],
        },
    )
    q = _drain(client)
    assert q["counts"]["pending"] == 0
    assert q["running"] is None
    assert len(q["done"]) == 4
    assert all(j["status"] == "ok" for j in q["done"])
    assert all(j["run_id"] is not None for j in q["done"])


def test_current_idle_when_never_launched(client):
    r = client.get("/api/runs/current")
    assert r.status_code == 200
    assert r.json() == {"status": "idle", "pending_count": 0}


# --- OpenRouter model catalog picker --------------------------------------
OPENROUTER_URL = "https://openrouter.ai/api/v1/models"

CATALOG_PAYLOAD = {
    "data": [
        {
            "id": "openai/gpt-5.6-terra",
            "name": "OpenAI: GPT-5.6 Terra",
            "context_length": 200000,
            "pricing": {"prompt": "0.0000012", "completion": "0.0000048"},
        },
        {
            "id": "anthropic/claude-sonnet-5",
            "name": "Anthropic: Claude Sonnet 5",
            "context_length": 500000,
            "pricing": {"prompt": "0.000003", "completion": "0.000015"},
        },
        {
            "id": "z-ai/glm-5.2",
            "name": "Z.AI: GLM 5.2",
            "context_length": 128000,
            "pricing": {"prompt": "0.0000006", "completion": None},
        },
    ]
}


@respx.mock
def test_models_slim_shape_and_sorted(client):
    route = respx.get(OPENROUTER_URL).mock(
        return_value=Response(200, json=CATALOG_PAYLOAD)
    )
    r = client.get("/api/models")
    assert r.status_code == 200
    data = r.json()
    assert route.called
    # Sorted by id, slim shape only.
    assert [m["id"] for m in data] == [
        "anthropic/claude-sonnet-5",
        "openai/gpt-5.6-terra",
        "z-ai/glm-5.2",
    ]
    first = data[0]
    assert set(first.keys()) == {
        "id", "name", "lab", "context_length", "max_completion_tokens",
        "prompt_price", "completion_price", "cache_read_price", "cache_write_price",
        "input_modalities", "output_modalities",
        "supports_vision", "supports_reasoning", "reasoning", "knowledge_cutoff",
        "provider_route", "long_context",
    }
    # Absent architecture/supported_parameters default both flags to False.
    assert first["supports_vision"] is False
    assert first["supports_reasoning"] is False
    assert first["reasoning"] is None
    # anthropic/* runs on the Anthropic API, so the catalog shows Anthropic's
    # own rates (Sonnet 5: $2/$10 per MTok), not OpenRouter's.
    assert first["provider_route"] == "anthropic"
    assert first["prompt_price"] == "0.000002"
    assert first["completion_price"] == "0.00001"
    # Lab is derived from the id prefix.
    assert first["lab"] == "anthropic"
    # Null pricing survives as null.
    glm = next(m for m in data if m["id"] == "z-ai/glm-5.2")
    assert glm["completion_price"] is None
    assert glm["provider_route"] == "openrouter"
    # openai/* runs on the OpenAI API: OpenAI's own rates (GPT-5.6 Terra:
    # $2 in / $0.20 cached / $12 out per MTok), not OpenRouter's, and no
    # 30-minute cache-write rate ($2.50).
    terra = next(m for m in data if m["id"] == "openai/gpt-5.6-terra")
    assert terra["provider_route"] == "openai"
    assert terra["prompt_price"] == "0.000002"
    assert terra["cache_read_price"] == "0.0000002"
    assert terra["completion_price"] == "0.000012"
    assert terra["cache_write_price"] == "0.0000025"
    # Its >272K-token card (whole request): $4 in / $18 out per MTok.
    assert terra["long_context"] == {"threshold_tokens": 272000,
                                     "prompt_price": "0.000004",
                                     "completion_price": "0.000018"}
    # Sonnet 5 has a single card; OpenRouter models carry none of ours.
    assert first["long_context"] is None
    assert glm["long_context"] is None


@respx.mock
def test_models_long_context_card_for_tiered_anthropic_model(client):
    payload = {"data": [{"id": "anthropic/claude-haiku-5.5", "name": "Haiku 5.5"}]}
    respx.get(OPENROUTER_URL).mock(return_value=Response(200, json=payload))
    (model,) = client.get("/api/models").json()
    assert model["long_context"] == {"threshold_tokens": 100000,
                                     "prompt_price": "0.0000005",
                                     "completion_price": "0.0000025"}


@respx.mock
def test_models_openrouter_only_vendor_ids_keep_openrouter_route_and_rates(client):
    payload = {"data": [
        {"id": "openai/gpt-future-9", "name": "Future",
         "pricing": {"prompt": "0.000001", "completion": "0.000002"}},
        {"id": "openai/gpt-oss-120b", "name": "gpt-oss",
         "pricing": {"prompt": "0.0000001", "completion": "0.0000005"}},
        {"id": "anthropic/claude-sonnet-5:beta", "name": "Sonnet (self-moderated)",
         "pricing": {"prompt": "0.000003", "completion": "0.000015"}},
    ]}
    respx.get(OPENROUTER_URL).mock(return_value=Response(200, json=payload))
    by_id = {m["id"]: m for m in client.get("/api/models").json()}
    # Ids the vendor API does not serve run (and bill) on OpenRouter.
    for model_id, price in (("openai/gpt-future-9", "0.000001"),
                            ("openai/gpt-oss-120b", "0.0000001"),
                            ("anthropic/claude-sonnet-5:beta", "0.000003")):
        assert by_id[model_id]["provider_route"] == "openrouter", model_id
        assert by_id[model_id]["prompt_price"] == price, model_id
        assert by_id[model_id]["long_context"] is None


@respx.mock
def test_models_search_by_id_and_name(client):
    respx.get(OPENROUTER_URL).mock(return_value=Response(200, json=CATALOG_PAYLOAD))
    # Match by id substring.
    r = client.get("/api/models", params={"search": "gpt-5.6"})
    ids = [m["id"] for m in r.json()]
    assert ids == ["openai/gpt-5.6-terra"]
    # Match by name substring (case-insensitive), not present in id.
    r = client.get("/api/models", params={"search": "anthropic"})
    ids = [m["id"] for m in r.json()]
    assert ids == ["anthropic/claude-sonnet-5"]


@respx.mock
def test_models_limit_caps(client):
    respx.get(OPENROUTER_URL).mock(return_value=Response(200, json=CATALOG_PAYLOAD))
    r = client.get("/api/models", params={"limit": 2})
    assert len(r.json()) == 2


@respx.mock
def test_models_cached_no_refetch_within_hour(client):
    route = respx.get(OPENROUTER_URL).mock(
        return_value=Response(200, json=CATALOG_PAYLOAD)
    )
    r1 = client.get("/api/models")
    assert r1.status_code == 200
    r2 = client.get("/api/models", params={"search": "glm"})
    assert r2.status_code == 200
    # Second call filters from the cache; upstream hit exactly once.
    assert route.call_count == 1


CATALOG_CAPS_PAYLOAD = {
    "data": [
        {
            "id": "a/vision-model",
            "name": "Vision",
            "architecture": {"input_modalities": ["text", "image"]},
            "supported_parameters": ["temperature", "max_tokens"],
        },
        {
            "id": "b/reasoner",
            "name": "Reasoner",
            "architecture": {"input_modalities": ["text"]},
            "supported_parameters": ["reasoning", "max_tokens"],
        },
        {
            "id": "c/plain",
            "name": "Plain",
            "architecture": {"input_modalities": ["text"]},
            "supported_parameters": ["temperature"],
        },
        {
            "id": "d/modality-string",
            "name": "ModalityString",
            "architecture": {"modality": "text+image->text"},
            "supported_parameters": ["include_reasoning"],
        },
    ]
}


@respx.mock
def test_models_vision_and_reasoning_flags(client):
    respx.get(OPENROUTER_URL).mock(
        return_value=Response(200, json=CATALOG_CAPS_PAYLOAD)
    )
    data = client.get("/api/models").json()
    by_id = {m["id"]: m for m in data}
    # Image in input_modalities -> vision; plain text params -> no reasoning.
    assert by_id["a/vision-model"]["supports_vision"] is True
    assert by_id["a/vision-model"]["supports_reasoning"] is False
    # "reasoning" in supported_parameters -> reasoning; text-only -> no vision.
    assert by_id["b/reasoner"]["supports_reasoning"] is True
    assert by_id["b/reasoner"]["supports_vision"] is False
    # A plain text model: both false.
    assert by_id["c/plain"]["supports_vision"] is False
    assert by_id["c/plain"]["supports_reasoning"] is False
    # Fallback: image in the modality STRING, include_reasoning param.
    assert by_id["d/modality-string"]["supports_vision"] is True
    assert by_id["d/modality-string"]["supports_reasoning"] is True
    # Param-inferred reasoning (no reasoning object) falls back to the full
    # gateway effort ladder and is not mandatory.
    reasoner = by_id["b/reasoner"]["reasoning"]
    assert reasoner["supported_efforts"] == ["max", "xhigh", "high", "medium", "low", "minimal"]
    assert reasoner["mandatory"] is False
    assert reasoner["default_effort"] is None
    # A plain model exposes no reasoning object.
    assert by_id["c/plain"]["reasoning"] is None


CATALOG_META_PAYLOAD = {
    "data": [
        {
            "id": "anthropic/claude-sonnet-5",
            "name": "Anthropic: Claude Sonnet 5",
            "context_length": 500000,
            "knowledge_cutoff": "2025-08",
            "architecture": {
                "input_modalities": ["text", "image"],
                "output_modalities": ["text"],
            },
            "pricing": {
                "prompt": "0.000003",
                "completion": "0.000015",
                "input_cache_read": "0.0000003",
                "input_cache_write": "0.00000375",
            },
            "top_provider": {"max_completion_tokens": 64000},
            "supported_parameters": ["reasoning", "max_tokens"],
            "reasoning": {
                "supported_efforts": ["high", "medium", "low"],
                "default_effort": "medium",
                "default_enabled": True,
                "supports_max_tokens": True,
                "mandatory": False,
            },
        },
        {
            "id": "some-lab/always-thinks",
            "name": "Always Thinks",
            "reasoning": {
                "supported_efforts": None,
                "default_effort": "high",
                "mandatory": True,
            },
        },
    ]
}


@respx.mock
def test_models_reasoning_and_pricing_metadata(client):
    respx.get(OPENROUTER_URL).mock(
        return_value=Response(200, json=CATALOG_META_PAYLOAD)
    )
    by_id = {m["id"]: m for m in client.get("/api/models").json()}

    sonnet = by_id["anthropic/claude-sonnet-5"]
    assert sonnet["max_completion_tokens"] == 64000
    assert sonnet["cache_read_price"] == "0.0000002"   # Anthropic rate card
    assert sonnet["cache_write_price"] == "0.0000025"
    assert sonnet["input_modalities"] == ["text", "image"]
    assert sonnet["output_modalities"] == ["text"]
    assert sonnet["knowledge_cutoff"] == "2025-08"
    assert sonnet["supports_vision"] is True
    assert sonnet["reasoning"] == {
        "supported_efforts": ["high", "medium", "low"],
        "default_effort": "medium",
        "default_enabled": True,
        "supports_max_tokens": True,
        "mandatory": False,
    }

    # supported_efforts: null -> full gateway ladder; mandatory carries through.
    forced = by_id["some-lab/always-thinks"]
    assert forced["reasoning"]["mandatory"] is True
    assert forced["reasoning"]["supported_efforts"] == [
        "max", "xhigh", "high", "medium", "low", "minimal",
    ]
    # Absent pricing/top_provider degrade to null, not error.
    assert forced["max_completion_tokens"] is None
    assert forced["cache_read_price"] is None


@respx.mock
def test_models_upstream_500_empty_cache_502(client):
    respx.get(OPENROUTER_URL).mock(return_value=Response(500))
    r = client.get("/api/models")
    assert r.status_code == 502
    assert r.json()["error"] == "could not reach the OpenRouter catalog"


def test_frontend_served(client):
    # Root serves the single-page UI HTML with the app title.
    r = client.get("/")
    assert r.status_code == 200
    assert "text/html" in r.headers["content-type"]
    assert "Blender-Bench" in r.text


def test_run_matrix_summarizes_successes_and_failures(client, repo):
    failed = {
        **FIXTURE_METRICS,
        "run_id": "smoke-cube__sonnet-5-raw__r2__20260713-111010",
        "status": "model_error",
        "done_declared": False,
        "errors": ["provider failed"],
    }
    run_dir = repo / "runs" / failed["run_id"]
    run_dir.mkdir(parents=True)
    (run_dir / "metrics.json").write_text(json.dumps(failed), encoding="utf-8")

    r = client.get("/api/run-matrix")
    assert r.status_code == 200
    assert r.json() == {
        "cells": [
            {
                "task": "smoke-cube",
                "contestant": "sonnet-5",
                "mode": "full",
                "total": 2,
                "successful": 1,
                "failed": 1,
                "current_prompt_version": "v1",
                "current_total": 2,
                "current_successful": 1,
                "current_failed": 1,
                "latest_run_id": failed["run_id"],
                "latest_status": "model_error",
                "latest_prompt_version": "v1",
            }
        ]
    }


def test_run_matrix_cells_are_keyed_by_mode(client, repo):
    run_id = "smoke-cube__sonnet-5__oneshot__r1__20260713-120000"
    run_dir = repo / "runs" / run_id
    (run_dir / "renders").mkdir(parents=True)
    (run_dir / "metrics.json").write_text(json.dumps({
        "run_id": run_id,
        "task": "smoke-cube",
        "slug": "sonnet-5",
        "model": "anthropic/claude-sonnet-5",
        "harness": "oneshot",
        "mode": "oneshot",
        "status": "ok",
        "done_declared": True,
        "cost_usd": 0.02,
        "errors": [],
    }), encoding="utf-8")
    (run_dir / "renders" / "hero.png").write_bytes(b"\x89PNG")

    cells = client.get("/api/run-matrix").json()["cells"]
    modes = sorted(
        cell["mode"] for cell in cells
        if cell["task"] == "smoke-cube" and cell["contestant"] == "sonnet-5"
    )
    assert modes == ["full", "oneshot"]


def _matrix_cell_for_task_header(client, repo, extra_header: str) -> dict:
    task_path = repo / "tasks" / "smoke-cube.md"
    task_path.write_text(
        TASK_A.replace("capture: stills", "capture: stills\nprompt_version: v2" + extra_header),
        encoding="utf-8",
    )
    return client.get("/api/run-matrix").json()["cells"][0]


def test_matrix_unjudged_task_keeps_older_version_outdated(client, repo):
    cell = _matrix_cell_for_task_header(client, repo, "")
    assert cell["current_successful"] == 0


def test_matrix_judged_compatible_task_counts_older_version_as_current(client, repo):
    cell = _matrix_cell_for_task_header(client, repo, "\nprompt_breaking: []")
    assert cell["current_prompt_version"] == "v2"
    assert cell["current_successful"] == 1
    assert cell["latest_prompt_version"] == "v1"


def test_matrix_breaking_change_keeps_older_epoch_outdated(client, repo):
    cell = _matrix_cell_for_task_header(client, repo, "\nprompt_breaking: [v2]")
    assert cell["current_successful"] == 0


def test_batch_can_skip_successful_pairs(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo))

    r = client.post(
        "/api/batch",
        json={
            "tasks": ["smoke-cube", "cabin-pond"],
            "contestants": ["sonnet-5"],
            "skip_completed": True,
        },
    )
    assert r.status_code == 200
    body = r.json()
    assert body["enqueued"] == 1
    assert [(j["task"], j["contestant"]) for j in body["jobs"]] == [
        ("cabin-pond", "sonnet-5")
    ]
    assert body["skipped"] == [
        {"task": "smoke-cube", "contestant": "sonnet-5", "reason": "successful"}
    ]


def test_outdated_success_is_visible_and_eligible_for_refresh(client, repo, monkeypatch):
    task_path = repo / "tasks" / "smoke-cube.md"
    task_path.write_text(
        TASK_A.replace("capture: stills", "capture: stills\nprompt_version: v2"),
        encoding="utf-8",
    )

    cell = client.get("/api/run-matrix").json()["cells"][0]
    assert cell["successful"] == 1
    assert cell["current_prompt_version"] == "v2"
    assert cell["current_total"] == 0
    assert cell["current_successful"] == 0
    assert cell["latest_prompt_version"] == "v1"

    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo))
    response = client.post(
        "/api/batch",
        json={
            "tasks": ["smoke-cube"],
            "contestants": ["sonnet-5"],
            "skip_completed": True,
        },
    )
    assert response.status_code == 200
    assert response.json()["enqueued"] == 1
    assert response.json()["skipped"] == []


def test_batch_skip_omits_active_pair(client, monkeypatch):
    _set_provider_keys(monkeypatch)
    appmod._CURRENT = appmod.Job(id="j-active", task="cabin-pond", contestant="sonnet-5")

    r = client.post(
        "/api/batch",
        json={
            "tasks": ["cabin-pond"],
            "contestants": ["sonnet-5"],
            "skip_completed": True,
        },
    )
    assert r.status_code == 200
    assert r.json()["enqueued"] == 0
    assert r.json()["skipped"] == [
        {"task": "cabin-pond", "contestant": "sonnet-5", "reason": "active"}
    ]


def test_publication_roundtrip_persists_and_marks_runs(client, repo):
    run_id = FIXTURE_METRICS["run_id"]
    r = client.put(f"/api/runs/{run_id}/publication", json={"published": True})
    assert r.status_code == 200
    assert r.json() == {"run_id": run_id, "published": True}

    manifest = json.loads((repo / "data" / "published-runs.json").read_text(encoding="utf-8"))
    assert manifest == {"version": 1, "run_ids": [run_id]}
    assert client.get("/api/runs").json()[0]["published"] is True
    assert client.get(f"/api/runs/{run_id}").json()["published"] is True

    r = client.put(f"/api/runs/{run_id}/publication", json={"published": False})
    assert r.status_code == 200
    assert r.json()["published"] is False
    assert json.loads((repo / "data" / "published-runs.json").read_text())["run_ids"] == []


def test_publication_rejects_unsuccessful_and_unsafe_runs(client, repo):
    failed_id = "cabin-pond__sonnet-5-raw__r1__20260713-121010"
    run_dir = repo / "runs" / failed_id
    run_dir.mkdir(parents=True)
    (run_dir / "metrics.json").write_text(
        json.dumps({**FIXTURE_METRICS, "run_id": failed_id, "task": "cabin-pond", "status": "crash"}),
        encoding="utf-8",
    )

    assert client.put(f"/api/runs/{failed_id}/publication", json={"published": True}).status_code == 409
    assert client.put("/api/runs/../publication", json={"published": True}).status_code in {404, 422}
    # Static assets are mounted and reachable.
    css = client.get("/static/style.css")
    assert css.status_code == 200


@pytest.mark.parametrize("route", ["anthropic", "openai", "openrouter", None])
def test_run_summary_and_detail_expose_provider_route(client, repo, route):
    rid = FIXTURE_METRICS["run_id"]
    metrics = {**FIXTURE_METRICS}
    if route is not None:
        metrics["provider_route"] = route
    (repo / "runs" / rid / "metrics.json").write_text(
        json.dumps(metrics), encoding="utf-8")

    assert client.get("/api/runs").json()[0]["provider_route"] == route
    assert client.get(f"/api/runs/{rid}").json()["metrics"].get("provider_route") == route


def _add_reference_task_and_blind_contestant(repo):
    (repo / "tasks" / "_assets" / "ref-task").mkdir(parents=True)
    (repo / "tasks" / "_assets" / "ref-task" / "front.png").write_bytes(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (1).to_bytes(4, "big") * 2)
    (repo / "tasks" / "ref-task.md").write_text(
        "id: ref-task\ntitle: Ref task\ncategory: modeling\ndifficulty: 3\n"
        "references: [_assets/ref-task/front.png]\n---\nModel the drawing.\n",
        encoding="utf-8",
    )
    path = repo / "harness" / "contestants.yaml"
    path.write_text(
        path.read_text(encoding="utf-8")
        + "  - slug: blind/raw\n    model: openai/blind\n    harness: raw\n"
          "    vision: false\n",
        encoding="utf-8",
    )


def test_launch_run_rejects_reference_task_for_non_vision_contestant(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _add_reference_task_and_blind_contestant(repo)
    r = client.post("/api/runs", json={"task": "ref-task", "contestant": "blind"})
    assert r.status_code == 400
    assert "not a vision model" in r.json()["error"]
    ok = client.post("/api/runs", json={"task": "ref-task", "contestant": "gpt-5.2"})
    assert ok.status_code == 200


def test_launch_run_rejects_non_full_mode_for_reference_task(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _add_reference_task_and_blind_contestant(repo)
    r = client.post("/api/runs", json={"task": "ref-task", "contestant": "gpt-5.2",
                                       "mode": "oneshot"})
    assert r.status_code == 400


def test_batch_skips_non_vision_pairs_with_reason(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _add_reference_task_and_blind_contestant(repo)
    r = client.post("/api/batch", json={"tasks": ["ref-task", "smoke-cube"],
                                        "contestants": ["blind", "gpt-5.2"]})
    assert r.status_code == 200
    body = r.json()
    assert body["enqueued"] == 3
    assert body["skipped"] == [
        {"task": "ref-task", "contestant": "blind", "reason": "no_vision"}]
    tasks = {t["id"]: t for t in client.get("/api/tasks").json()}
    assert tasks["ref-task"]["has_references"] is True
    assert tasks["smoke-cube"]["has_references"] is False


def test_oversized_reference_rejected_on_launch_and_skipped_in_batch(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    _add_reference_task_and_blind_contestant(repo)
    (repo / "tasks" / "_assets" / "ref-task" / "front.png").write_bytes(
        b"\x89PNG\r\n\x1a\n" + b"\0" * (4 * 1024 * 1024))
    r = client.post("/api/runs", json={"task": "ref-task", "contestant": "gpt-5.2"})
    assert r.status_code == 400 and "MB" in r.json()["error"]
    b = client.post("/api/batch", json={"tasks": ["ref-task"], "contestants": ["gpt-5.2"]})
    assert b.json()["enqueued"] == 0
    assert b.json()["skipped"][0]["reason"] == "invalid_inputs"


def test_tasks_listing_reports_tasks_that_fail_to_load(client, repo):
    (repo / "tasks" / "bad.md").write_text(
        "id: bad\ntitle: Bad\ncategory: modeling\ndifficulty: 1\n"
        "references: [a.png]\nmodes: [full, oneshot]\n---\nx\n", encoding="utf-8")
    bad = [t for t in client.get("/api/tasks").json() if t.get("load_error")]
    assert bad and bad[0]["id"] == "bad" and "only support mode" in bad[0]["load_error"]


def test_tasks_listing_skips_documentation_files(client, repo):
    # tasks/CONVENTIONS.md was listed as an "invalid" task, so selecting a whole
    # Eval Lab row sent it to /api/batch and the launch 404'd.
    (repo / "tasks" / "CONVENTIONS.md").write_text(
        "# Task Authoring Conventions\n\nprose\n", encoding="utf-8")
    ids = [t["id"] for t in client.get("/api/tasks").json()]
    assert "CONVENTIONS" not in ids


# --- Google route (web-launch-058) -------------------------------------------

GOOGLE_TEST_KEY = "fake-google-test-secret-value"


def _add_google_contestant(repo):
    path = repo / "harness" / "contestants.yaml"
    path.write_text(path.read_text(encoding="utf-8")
                    + "  - slug: gemini-4-argon\n    model: google/gemini-4-argon\n"
                      "    harness: raw\n    vision: true\n", encoding="utf-8")


def test_google_contestant_routes_to_google(client, repo):
    _add_google_contestant(repo)
    routes = {c["slug"]: c["provider_route"] for c in client.get("/api/contestants").json()}
    assert routes["gemini-4-argon"] == "google"


def test_launch_google_contestant_without_credentials_names_both_backends(
        client, repo, monkeypatch):
    _add_google_contestant(repo)
    _set_provider_keys(monkeypatch)  # every other route configured
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gemini-4-argon"})
    assert r.status_code == 400
    body = r.json()
    assert "Google API key" in body["error"]
    (entry,) = body["missing_keys"]
    assert entry["route"] == "google"
    assert entry["env_vars"] == ["BLENDERBENCH_GOOGLE_API_KEY", "GEMINI_API_KEY",
                                 "GOOGLE_API_KEY", "BLENDERBENCH_GOOGLE_CLOUD_PROJECT"]
    assert entry["contestants"] == ["gemini-4-argon"]
    assert appmod._PENDING == []


def test_forced_vertex_backend_without_project_names_only_the_project(
        client, repo, monkeypatch):
    _add_google_contestant(repo)
    monkeypatch.setenv("GEMINI_API_KEY", GOOGLE_TEST_KEY)
    monkeypatch.setenv("BLENDERBENCH_GOOGLE_BACKEND", "vertex")
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gemini-4-argon"})
    assert r.status_code == 400
    assert r.json()["missing_keys"][0]["env_vars"] == ["BLENDERBENCH_GOOGLE_CLOUD_PROJECT"]
    assert client.get("/api/health").json()["google_key_configured"] is False


@pytest.mark.parametrize("env", [
    {"BLENDERBENCH_GOOGLE_API_KEY": GOOGLE_TEST_KEY},
    {"GEMINI_API_KEY": GOOGLE_TEST_KEY},
    {"GOOGLE_API_KEY": GOOGLE_TEST_KEY},
    {"BLENDERBENCH_GOOGLE_CLOUD_PROJECT": "my-project"},
])
def test_either_google_backend_satisfies_gating_and_health(client, repo, monkeypatch, env):
    _add_google_contestant(repo)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    r = client.post("/api/runs", json={"task": "smoke-cube", "contestant": "gemini-4-argon"})
    assert r.status_code == 200, r.json()
    health = client.get("/api/health").json()
    assert health["google_key_configured"] is True
    assert "my-project" not in json.dumps(health)


def test_google_key_endpoint_persists_without_echoing(client, repo, monkeypatch):
    captured = []

    def save(value):
        captured.append(value)
        monkeypatch.setenv("BLENDERBENCH_GOOGLE_API_KEY", value)
        path = repo / ".runner" / "google-key.dpapi"
        path.parent.mkdir(exist_ok=True)
        path.write_text("protected", encoding="utf-8")
        return path

    _patch_store(monkeypatch, "google", save=save)
    response = client.post("/api/settings/google", json={"api_key": GOOGLE_TEST_KEY})
    assert response.status_code == 200
    assert response.json() == {"configured": True, "persisted": True}
    assert GOOGLE_TEST_KEY not in response.text
    assert captured == [GOOGLE_TEST_KEY]
    health = client.get("/api/health").json()
    assert health["google_key_configured"] is True
    assert health["google_key_persisted"] is True
    assert health["openai_key_configured"] is False


def test_google_key_endpoint_rejects_bad_values(client, monkeypatch):
    monkeypatch.setattr(appmod.runner_secrets, "_protect_with_dpapi",
                        lambda _value: pytest.fail("invalid key must not be protected"))
    bad = client.post("/api/settings/google", json={"api_key": "short"})
    assert bad.status_code == 422
    assert bad.json() == {"error": "Enter a valid single-line Google API key."}


def test_google_key_endpoint_clears(client, repo, monkeypatch):
    path = repo / ".runner" / "google-key.dpapi"
    path.parent.mkdir(exist_ok=True)
    path.write_text("protected", encoding="utf-8")
    monkeypatch.setenv("BLENDERBENCH_GOOGLE_API_KEY", GOOGLE_TEST_KEY)

    def clear():
        path.unlink(missing_ok=True)
        monkeypatch.delenv("BLENDERBENCH_GOOGLE_API_KEY", raising=False)

    _patch_store(monkeypatch, "google", clear=clear)
    assert client.delete("/api/settings/google").json() == {
        "configured": False, "persisted": False}
    assert client.get("/api/health").json()["google_key_persisted"] is False


@pytest.mark.parametrize("error", [
    # What a failed google run puts in job.error.
    "provider call failed: Google failed after 5 attempts: HTTP 429 RESOURCE_EXHAUSTED: "
    "You exceeded your current quota, please check your plan and billing details.",
    "provider call failed: HTTP 400 INVALID_ARGUMENT: API key not valid. "
    "Please pass a valid API key.",
    "provider call failed: HTTP 403 PERMISSION_DENIED: Vertex AI API has not been used "
    "in project before or it is disabled.",
    "provider call failed: Google credentials error (DefaultCredentialsError): "
    "Your default credentials were not found.",
])
def test_google_account_failures_pause_the_queue(error):
    assert appmod._is_queue_stopping_error(error) is True


def test_transient_google_failures_do_not_pause_the_queue():
    assert appmod._is_queue_stopping_error(
        "provider call failed: Google failed after 5 attempts: HTTP 503 UNAVAILABLE: "
        "The model is overloaded.") is False


@respx.mock
def test_models_google_rows_show_google_rates(client):
    payload = {"data": [
        {"id": "google/gemini-4-hydrogen", "name": "Gemini 4 Hydrogen",
         "pricing": {"prompt": "0.000009", "completion": "0.000009"}},
        {"id": "google/gemini-3.1-pro-preview", "name": "Gemini 3.1 Pro",
         "pricing": {"prompt": "0.000009", "completion": "0.000009"}},
        {"id": "google/gemini-4-argon:batch", "name": "Argon batch",
         "pricing": {"prompt": "0.000001", "completion": "0.000005"}},
    ]}
    respx.get(OPENROUTER_URL).mock(return_value=Response(200, json=payload))
    by_id = {m["id"]: m for m in client.get("/api/models").json()}
    hydrogen = by_id["google/gemini-4-hydrogen"]
    assert hydrogen["provider_route"] == "google"
    # Gemini 4 Hydrogen: $1.50 in / $0.075 cached / $7.50 out per MTok, no write rate.
    assert hydrogen["prompt_price"] == "0.0000015"
    assert hydrogen["cache_read_price"] == "0.000000075"
    assert hydrogen["completion_price"] == "0.0000075"
    assert hydrogen["cache_write_price"] is None
    assert hydrogen["long_context"] is None
    assert by_id["google/gemini-3.1-pro-preview"]["long_context"] == {
        "threshold_tokens": 200000, "prompt_price": "0.000004",
        "completion_price": "0.000018"}
    batch = by_id["google/gemini-4-argon:batch"]
    assert batch["provider_route"] == "openrouter"
    assert batch["prompt_price"] == "0.000001"


# --- Chained tasks (web-launch-059) -----------------------------------------

def _add_chained_tasks(repo):
    tasks = repo / "tasks"
    (tasks / "build-arm.md").write_text(
        "id: build-arm\ntitle: Build arm\ncategory: modeling\ndifficulty: 3\n"
        "---\nBuild an arm.\n", encoding="utf-8")
    (tasks / "animate-arm.md").write_text(
        "id: animate-arm\ntitle: Animate arm\ncategory: animation\ndifficulty: 4\n"
        "depends_on: build-arm\n---\nAnimate your arm.\n", encoding="utf-8")


def _add_upstream_run(repo, slug="gpt-5.2"):
    run = repo / "runs" / f"build-arm__{slug}__r1__20261101-000000"
    run.mkdir(parents=True)
    (run / "metrics.json").write_text(json.dumps({
        "run_id": run.name, "task": "build-arm", "slug": slug, "status": "ok",
        "mode": "full", "finished_at": "2026-11-01T00:00:00"}), encoding="utf-8")
    (run / "scene.blend").write_bytes(b"BLENDER-arm")


def test_chained_task_launch_refused_without_upstream_run(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    _add_chained_tasks(repo)
    r = client.post("/api/runs", json={"task": "animate-arm", "contestant": "gpt-5.2"})
    assert r.status_code == 400 and "run 'build-arm'" in r.json()["error"]
    _add_upstream_run(repo)
    r = client.post("/api/runs", json={"task": "animate-arm", "contestant": "gpt-5.2"})
    assert r.status_code == 200


def test_batch_runs_upstream_before_its_chained_task(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    _add_chained_tasks(repo)
    # Dependent listed first: the batch still queues the upstream ahead of it.
    r = client.post("/api/batch", json={
        "tasks": ["animate-arm", "smoke-cube", "build-arm"],
        "contestants": ["sonnet-5/raw", "gpt-5.2/raw"]})
    assert r.status_code == 200
    order = [(j["contestant"], j["task"]) for j in r.json()["jobs"]]
    assert order == [
        ("sonnet-5", "build-arm"), ("sonnet-5", "animate-arm"), ("sonnet-5", "smoke-cube"),
        ("gpt-5.2", "build-arm"), ("gpt-5.2", "animate-arm"), ("gpt-5.2", "smoke-cube"),
    ]


def test_batch_skips_chained_task_whose_upstream_is_missing(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    _add_chained_tasks(repo)
    _add_upstream_run(repo, "gpt-5.2")
    r = client.post("/api/batch", json={
        "tasks": ["animate-arm"], "contestants": ["sonnet-5/raw", "gpt-5.2/raw"]})
    body = r.json()
    assert [(j["contestant"], j["task"]) for j in body["jobs"]] == [
        ("gpt-5.2", "animate-arm")]
    assert body["skipped"][0]["contestant"] == "sonnet-5"
    assert body["skipped"][0]["reason"] == "invalid_inputs"


def test_batch_pins_chained_job_to_its_upstream_job(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "_ensure_worker", lambda: None)
    _add_chained_tasks(repo)
    r = client.post("/api/batch", json={
        "tasks": ["build-arm", "animate-arm"], "contestants": ["gpt-5.2/raw"]})
    build, animate = r.json()["jobs"]
    assert build["after_job"] is None and animate["after_job"] == build["id"]


def test_chained_job_not_run_when_its_upstream_job_failed(client, repo, monkeypatch):
    import asyncio
    _set_provider_keys(monkeypatch)
    _add_chained_tasks(repo)
    _add_upstream_run(repo)  # an older ok arm exists, but must not be used
    called = []

    async def fake_run_once(*a, **k):
        called.append(k)
        raise AssertionError("must not run")

    monkeypatch.setattr(appmod, "run_once", fake_run_once)
    failed = appmod.Job(id="jx1", task="build-arm", contestant="gpt-5.2",
                        status="error", run_id="build-arm__gpt-5.2__r2__x")
    monkeypatch.setattr(appmod, "_DONE", [failed])
    job = appmod.Job(id="jx2", task="animate-arm", contestant="gpt-5.2",
                     after_job="jx1")
    asyncio.run(appmod._run_job(job, appmod.RunControl()))
    assert called == [] and job.status == "error"
    assert "jx1" in job.error and "older scene" in job.error


# --- Generic job envelope: POST /api/jobs (runner-workhorse-002) -------------
import dataclasses  # noqa: E402

from console import job_types  # noqa: E402

FIXTURE_RUN = FIXTURE_METRICS["run_id"]


def _fake_glb_type(monkeypatch, run=None, missing=None):
    """Replace optimize-glb's runner so no Node/glTF-Transform is needed."""
    calls = []

    def _run(run_dir, params):
        calls.append((run_dir.name, dict(params)))
        if run is not None:
            return run(run_dir, params)
        (run_dir / "scene.web.glb").write_bytes(b"web")
        return {"status": "optimized", "outputs": {"scene.web.glb": 3}}

    fake = dataclasses.replace(
        job_types.JOB_TYPES["optimize-glb"], run=_run, command=None,
        missing=(lambda: list(missing or [])))
    monkeypatch.setitem(job_types.JOB_TYPES, "optimize-glb", fake)
    return calls


def test_jobs_unknown_type_names_supported_types(client):
    r = client.post("/api/jobs", json={"type": "bogus", "subject": {"runs": ["x"]}})
    assert r.status_code == 400
    assert "optimize-glb" in r.json()["error"] and "eval" in r.json()["error"]
    assert r.json()["supported_types"] == ["eval", *job_types.JOB_TYPES]


def test_jobs_rejects_eval_type_and_bad_input(client, monkeypatch):
    _fake_glb_type(monkeypatch)
    assert client.post("/api/jobs", json={"type": "eval"}).status_code == 400
    bad_subject = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {}})
    assert bad_subject.status_code == 400
    bad_params = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}, "params": {"nope": 1}})
    assert bad_params.status_code == 400 and "nope" in bad_params.json()["error"]
    unknown_run = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": ["no-such-run", "../x"]}})
    assert unknown_run.status_code == 404
    assert "no-such-run" in unknown_run.json()["unknown_runs"]
    assert appmod._PENDING == [] and appmod._CURRENT is None


def test_jobs_missing_capability_is_409(client, monkeypatch):
    _fake_glb_type(monkeypatch, missing=["node (not found on PATH)"])
    r = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    assert r.status_code == 409
    assert "node" in r.json()["error"]
    assert appmod._PENDING == []


def test_optimize_glb_job_runs_and_reports(client, repo, monkeypatch):
    calls = _fake_glb_type(monkeypatch)
    r = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]},
        "params": {"force": True}, "class": "post", "origin": "eval-lab"})
    assert r.status_code == 200
    jobs = r.json()["jobs"]
    assert len(jobs) == 1 and jobs[0]["type"] == "optimize-glb"
    assert jobs[0]["subject"] == {"run_id": FIXTURE_RUN}
    _drain(client)
    got = client.get(f"/api/jobs/{jobs[0]['id']}").json()
    assert got["status"] == "ok" and got["result"]["status"] == "optimized"
    assert calls == [(FIXTURE_RUN, {"force": True, "record_metrics": True})]
    assert [j["id"] for j in client.get(f"/api/jobs?run_id={FIXTURE_RUN}").json()] == [got["id"]]
    assert client.get("/api/jobs?type=nope").json() == []
    assert client.get("/api/jobs/j999").status_code == 404
    # The companion rides the existing run-sync manifest.
    files = client.get(f"/api/runs/{FIXTURE_RUN}/files").json()["files"]
    assert "scene.web.glb" in {f["path"] for f in files}


def test_jobs_all_expands_to_every_run_with_a_glb(client, repo, monkeypatch):
    calls = _fake_glb_type(monkeypatch)
    other = repo / "runs" / "other-run"
    other.mkdir()
    (other / "scene.glb").write_bytes(b"x")
    (other / "metrics.json").write_text("{}", encoding="utf-8")
    unfinished = repo / "runs" / "unfinished-run"  # no metrics.json: in progress, never touched
    unfinished.mkdir()
    (unfinished / "scene.glb").write_bytes(b"x")
    (repo / "runs" / "no-glb-run").mkdir()
    r = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": "all"}})
    assert r.status_code == 200
    _drain(client)
    assert sorted(c[0] for c in calls) == sorted([FIXTURE_RUN, "other-run"])


def test_jobs_idempotency_key_and_natural_key_dedupe(client, repo, monkeypatch):
    _fake_glb_type(monkeypatch)
    # Block the worker with a long job so later jobs stay pending.
    gate = threading.Event()
    _fake_glb_type(monkeypatch, run=lambda d, p: gate.wait(5) and {"status": "ok"})
    first = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]},
        "idempotency_key": "req-1"}).json()
    again = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]},
        "idempotency_key": "req-1"}).json()
    assert again["deduped"] is True
    assert [j["id"] for j in again["jobs"]] == [j["id"] for j in first["jobs"]]
    # No key, same run + params while the first is live: natural key dedupes.
    natural = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}}).json()
    assert natural["deduped"] is True
    assert natural["jobs"][0]["id"] == first["jobs"][0]["id"]
    # Different params are a different job.
    forced = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]},
        "params": {"force": True}}).json()
    assert forced["deduped"] is False
    gate.set()
    _drain(client)


def test_cpu_job_runs_beside_an_eval_and_evals_stay_serial(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    order = []
    inner = _make_fake_run_once(repo)

    async def slow_eval(task, contestant, config, provider, **kw):
        order.append("eval-start")
        await asyncio.sleep(0.4)
        order.append("eval-end")
        return await inner(task, contestant, config, provider, **kw)

    monkeypatch.setattr(appmod, "run_once", slow_eval)
    _fake_glb_type(monkeypatch, run=lambda d, p: order.append("glb") or {"status": "ok"})
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    deadline = time.time() + 2
    while not order and time.time() < deadline:
        time.sleep(0.02)
    client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    client.post("/api/runs", json={"task": "cabin-pond", "contestant": "gpt-5.2/raw"})
    q = _drain(client)
    # The CPU lane does not wait for the blender lane; the two evals never overlap.
    assert order.index("glb") < order.index("eval-end")
    assert [e for e in order if e != "glb"] == ["eval-start", "eval-end", "eval-start", "eval-end"]
    assert sorted(j["type"] for j in q["done"]) == ["eval", "eval", "optimize-glb"]
    assert all(j["status"] == "ok" for j in q["done"])
    assert {j["lane"] for j in q["done"] if j["type"] == "optimize-glb"} == {"cpu"}


def test_failed_job_does_not_stall_or_pause_the_queue(client, repo, monkeypatch):
    _set_provider_keys(monkeypatch)
    monkeypatch.setattr(appmod, "run_once", _make_fake_run_once(repo))

    def boom(run_dir, params):
        raise RuntimeError("insufficient credits quota exceeded")  # eval-style pause text

    _fake_glb_type(monkeypatch, run=boom)
    client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    client.post("/api/runs", json={"task": "smoke-cube", "contestant": "sonnet-5/raw"})
    q = _drain(client)
    assert sorted((j["type"], j["status"]) for j in q["done"]) == [
        ("eval", "ok"), ("optimize-glb", "error")]
    assert "insufficient credits" in q["done"][0]["error"]
    assert q["paused"] is None


def test_jobs_reject_unfinished_run_and_bad_param_types(client, repo, monkeypatch):
    _fake_glb_type(monkeypatch)
    unfinished = repo / "runs" / "unfinished-run"
    unfinished.mkdir()
    r = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": ["unfinished-run"]}})
    assert r.status_code == 404 and "unfinished-run" in r.json()["unknown_runs"]
    for bad in ("yes", 1, None):
        r = client.post("/api/jobs", json={
            "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}, "params": {"force": bad}})
        assert r.status_code == 400 and "force" in r.json()["error"]


def test_jobs_params_normalised_before_dedupe(client, monkeypatch):
    gate = threading.Event()
    _fake_glb_type(monkeypatch, run=lambda d, p: gate.wait(5) and {"status": "ok"})
    a = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}}).json()
    b = client.post("/api/jobs", json={
        "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}, "params": {"force": False}}).json()
    assert b["deduped"] is True and b["jobs"][0]["id"] == a["jobs"][0]["id"]
    gate.set()
    _drain(client)


def test_jobs_idempotency_map_is_bounded_and_origin_capped(client, monkeypatch):
    _fake_glb_type(monkeypatch)
    monkeypatch.setattr(appmod, "_JOB_REQUESTS_CAP", 3)
    for i in range(5):
        r = client.post("/api/jobs", json={
            "type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]},
            "idempotency_key": f"k{i}", "origin": "o" * 500})
        assert r.status_code == 200
        _drain(client)
    assert list(appmod._JOB_REQUESTS) == ["k2", "k3", "k4"]
    assert len(client.get("/api/jobs").json()[0]["origin"]) == 64


def test_optimize_job_records_outcome_in_metrics_and_invalidates_fingerprint(client, repo, monkeypatch):
    def fake_optimize(run, **kw):
        (run / "scene.web.glb").write_bytes(b"w")
        return appmod.glb_optimize.OptimizeResult(run.name, "optimized", {"scene.web.glb": 1})

    monkeypatch.setattr(appmod.glb_optimize, "optimize_run_safe", fake_optimize)
    monkeypatch.setitem(job_types.JOB_TYPES, "optimize-glb", dataclasses.replace(
        job_types.JOB_TYPES["optimize-glb"], missing=lambda: [], command=None))
    cleared = []
    monkeypatch.setattr(appmod.lan_sync, "clear_fingerprints", lambda: cleared.append("all"))
    seen = []
    monkeypatch.setattr(appmod.lan_sync, "invalidate_fingerprint", seen.append)
    client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    _drain(client)
    metrics = json.loads((repo / "runs" / FIXTURE_RUN / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["capture"]["glb_optimize"]["status"] == "optimized"
    assert seen == [FIXTURE_RUN] and cleared == []


def test_typed_job_runs_on_a_daemon_thread_so_shutdown_never_joins_it(client, monkeypatch):
    gate = threading.Event()
    _fake_glb_type(monkeypatch, run=lambda d, p: gate.wait(5) and {"status": "ok"})
    client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    deadline = time.time() + 2
    workers = []
    while not workers and time.time() < deadline:
        workers = [t for t in threading.enumerate() if t.name.startswith("job-")]
        time.sleep(0.02)
    assert workers and all(t.daemon for t in workers)
    gate.set()
    _drain(client)


def test_jobs_registry_types_derive_from_harness(client):
    from blenderbench import jobs as harness_jobs
    assert set(job_types.JOB_TYPES) == set(harness_jobs.JOBS)
    r = client.post("/api/jobs", json={"type": "bogus", "subject": {"runs": ["x"]}})
    assert r.json()["supported_types"] == ["eval", *harness_jobs.JOBS]


@pytest.mark.parametrize("jtype,params", [
    ("camera-sidecar", {"force": True}), ("material-preview", {"resolution": 64}),
    ("orbit-video", {"frames": 4}), ("rerender", {}), ("strip-transcript", {})])
def test_jobs_accepts_new_types_with_stubbed_runner(client, monkeypatch, jtype, params):
    calls = []
    fake = dataclasses.replace(
        job_types.JOB_TYPES[jtype], missing=lambda: [], command=None,
        run=lambda d, p: calls.append((d.name, p)) or {"ok": True})
    monkeypatch.setitem(job_types.JOB_TYPES, jtype, fake)
    r = client.post("/api/jobs", json={"type": jtype, "subject": {"runs": [FIXTURE_RUN]},
                                       "params": params})
    assert r.status_code == 200, r.text
    bad = client.post("/api/jobs", json={"type": jtype, "subject": {"runs": [FIXTURE_RUN]},
                                         "params": {"nope": 1}})
    assert bad.status_code == 400


def test_jobs_missing_capability_is_409_for_blender_types(client, repo):
    _write_tools(repo, {"blender": {"version": "5.3", "match": "minor", "fix": "install Blender",
                                    "detect": {"kind": "exe-version", "exe": "nope.exe", "args": []}}})
    r = client.post("/api/jobs", json={"type": "camera-sidecar",
                                       "subject": {"runs": [FIXTURE_RUN]}})
    assert r.status_code == 409 and "install Blender" in r.json()["error"]


# --- runner capabilities (runner-workhorse-006) ---

@pytest.fixture(autouse=True)
def _no_capability_subprocesses(monkeypatch):
    """Suite never shells out to nvidia-smi / PowerShell / blender / node."""
    from console import capabilities
    monkeypatch.setattr(capabilities, "gpu_info", lambda: [])
    monkeypatch.setattr(capabilities, "_run_version", lambda *a, **k: None)
    capabilities._cache["tools"] = None
    capabilities._gpu["value"] = None


def _write_tools(repo, tools):
    import json as _json
    (repo / "runner-tools.json").write_text(_json.dumps({"tools": tools}), encoding="utf-8")
    from console import capabilities
    capabilities._cache["tools"] = None


def test_health_reports_capabilities(client, repo, monkeypatch):
    from console import capabilities
    monkeypatch.setattr(capabilities, "gpu_info", lambda: [{"name": "GPU", "vram_gb": 8.0, "driver": "1"}])
    capabilities._gpu["value"] = None
    _write_tools(repo, {
        "node": {"version": "22.14.0", "match": "major", "fix": "install node",
                 "detect": {"kind": "exe-version", "exe": "nope.exe", "args": []}},
        "brush": {"version": "0.3", "match": "minor", "optional": True, "fix": "install brush",
                  "detect": {"kind": "exe-version", "exe": "nope.exe", "args": []}}})
    caps = client.get("/api/health").json()["capabilities"]
    assert caps["gpu"][0]["vram_gb"] == 8.0
    assert caps["tools"]["brush"]["status"] == "missing" and caps["tools"]["brush"]["pinned"] == "0.3"
    assert set(caps["tools"]["brush"]) >= {"pinned", "installed", "status", "ok", "why"}
    assert caps["job_types"]["optimize-glb"].startswith("missing")


def test_jobs_409_names_missing_tool_and_fix(client, repo):
    _write_tools(repo, {
        "node": {"version": "22.14.0", "match": "major", "fix": "run setup to install Node",
                 "detect": {"kind": "exe-version", "exe": "nope.exe", "args": []}},
        "glb-optimize": {"version": "lockfile", "match": "exact", "fix": "npm ci", "requires": ["node"],
                         "detect": {"kind": "npm-lock", "dir": "tools/glb-optimize"}}})
    r = client.post("/api/jobs", json={"type": "optimize-glb", "subject": {"runs": [FIXTURE_RUN]}})
    assert r.status_code == 409
    err = r.json()["error"]
    assert "node" in err and "run setup to install Node" in err


def test_missing_for_takes_tool_name_list(repo):
    from console import capabilities
    _write_tools(repo, {"x": {"version": "1.0", "match": "minor", "fix": "get x",
                              "detect": {"kind": "exe-version", "exe": "nope.exe", "args": []}}})
    assert capabilities.missing_for([]) == []
    assert "get x" in capabilities.missing_for(["x"])[0]
    assert "not in runner-tools.json" in capabilities.missing_for(["zzz"])[0]


def test_capabilities_cache_detects_once_and_rechecks_missing_soon(repo, monkeypatch):
    from console import capabilities
    calls = []
    real = capabilities.compute_tools
    monkeypatch.setattr(capabilities, "compute_tools", lambda r, b: calls.append(1) or real(r, b))
    _write_tools(repo, {"x": {"version": "1.0", "match": "minor", "fix": "get x",
                              "detect": {"kind": "exe-version", "exe": "nope.exe", "args": []}}})
    capabilities.build(job_types.JOB_TYPES)
    capabilities.build(job_types.JOB_TYPES)
    capabilities.missing_for(["x"])
    assert len(calls) == 1  # one detection serves health + job check
    capabilities._cache["at"] -= 61  # a missing tool is re-checked after ~60 s, not an hour
    capabilities.tools_status()
    assert len(calls) == 2


def test_capabilities_errors_degrade_and_node_major_is_a_floor(repo):
    from console import capabilities
    (repo / "runner-tools.json").write_text("{not json", encoding="utf-8")
    capabilities._cache["tools"] = None
    assert "error" in capabilities.build(job_types.JOB_TYPES)
    spec = {"version": "22.14.0", "match": "major"}
    assert capabilities._status(spec, "24.1.0") == "ok"
    assert capabilities._status(spec, "20.0.0") == "mismatch"
    _write_tools(repo, {"a": {"version": "1", "match": "minor", "fix": "f", "requires": ["ghost"],
                              "detect": {"kind": "exe-version", "exe": "n.exe", "args": []}}})
    assert capabilities.tools_status()["a"]["ok"] is False  # no KeyError for an unknown requirement


# --- splat job type (scene-loading-007) ------------------------------------------------------------

def test_jobs_splat_is_refused_409_until_its_tools_are_installed(client, repo):
    missing_exe = {"kind": "exe-version", "exe": "nope.exe", "args": []}
    _write_tools(repo, {
        "blender": {"version": "5.3", "match": "minor", "fix": "install Blender", "detect": missing_exe},
        "node": {"version": "22.14.0", "match": "major", "fix": "install node", "detect": missing_exe},
        "brush": {"version": "0.3", "match": "minor", "optional": True, "detect": missing_exe,
                  "fix": "run setup-and-start-runner.ps1 (downloads Brush v0.3.0)"},
        "splat-transform": {"version": "3.12.0", "match": "exact", "optional": True, "requires": ["node"],
                            "fix": "run setup (npm ci of tools/splat-transform)",
                            "detect": {"kind": "npm-package", "dir": ".runner/tools/splat-transform",
                                       "package": "@playcanvas/splat-transform"}}})
    r = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN]}})
    assert r.status_code == 409
    err = r.json()["error"]
    assert "brush" in err and "downloads Brush v0.3.0" in err and "splat-transform" in err
    caps = client.get("/api/health").json()["capabilities"]
    assert caps["job_types"]["splat"].startswith("missing")


def test_jobs_splat_validates_params_and_queues_as_preemptible_maintenance(client, monkeypatch):
    fake = dataclasses.replace(job_types.JOB_TYPES["splat"], missing=lambda: [], command=None,
                               run=lambda d, p: {"status": "done"})
    monkeypatch.setitem(job_types.JOB_TYPES, "splat", fake)
    for bad in ({"resolution": 99999}, {"hero_budget": 2}, {"nope": 1}, {"force": "yes"}):
        r = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN]}, "params": bad})
        assert r.status_code == 400, bad
    r = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": [FIXTURE_RUN]},
                                       "params": {"steps": 30000}})
    assert r.status_code == 200, r.text
    job = r.json()["jobs"][0]
    assert job["class"] == "maintenance" and job["lane"] == "blender"
    assert job["params"]["steps"] == 30000 and job["params"]["force"] is False
    assert job["params"]["views"] is None and job["params"]["planner"] is None  # config.toml [splat] decides
    assert job_types.JOB_TYPES["splat"].preemptible


def test_splat_upgrade_plan_and_job(client, monkeypatch):
    plan = client.get(f"/api/splat-upgrade/{FIXTURE_RUN}").json()
    assert plan["run_id"] == FIXTURE_RUN and plan["eligible"] is False and plan["reason"]  # no finished splat here
    assert client.get("/api/splat-upgrade/no-such-run").status_code == 404
    fake = dataclasses.replace(job_types.JOB_TYPES["splat-upgrade"], missing=lambda: [], command=None,
                               run=lambda d, p: {"status": "done"})
    monkeypatch.setitem(job_types.JOB_TYPES, "splat-upgrade", fake)
    r = client.post("/api/jobs", json={"type": "splat-upgrade", "subject": {"runs": [FIXTURE_RUN]},
                                       "params": {"views": 600, "steps": 60000, "resolution": 2048, "samples": 64}})
    assert r.status_code == 200, r.text
    job = r.json()["jobs"][0]
    assert job["class"] == "maintenance" and job["params"]["resolution"] == 2048
    assert client.post("/api/jobs", json={"type": "splat-upgrade", "subject": {"runs": [FIXTURE_RUN]},
                                          "params": {"resolution": 4096}}).status_code == 400


def test_splat_anchors_endpoints_save_list_and_delete_per_run(client, repo):
    anchor = {"position": [0.0, 4.0, 1.5], "target": [0.0, 0.0, 1.0], "fov_deg": 50.0, "note": "back of the dog"}
    url = f"/api/splat-anchors/{FIXTURE_RUN}"
    assert client.get(url).json()["anchors"] == []
    r = client.post(url, json=anchor)
    assert r.status_code == 200, r.text
    (saved,) = r.json()["anchors"]
    assert saved["note"] == "back of the dog" and saved["id"] and saved["created_at"] and saved["position"] == anchor["position"]
    assert client.get(url).json()["anchors"] == [saved]  # kept in runs/<id>/splat/anchors.json, so it survives a reload
    assert (repo / "runs" / FIXTURE_RUN / "splat" / "anchors.json").is_file()
    second = client.post(url, json={**anchor, "note": "paws"}).json()["anchors"]
    assert [a["note"] for a in second] == ["back of the dog", "paws"]
    # an upgrade stamps the anchors it used as applied; the operator can re-arm one
    from blenderbench import splat_anchors
    splat_anchors.mark_applied(repo / "runs" / FIXTURE_RUN, [saved["id"]])
    assert client.get(url).json()["anchors"][0]["applied_at"]
    rearmed = client.post(f"{url}/{saved['id']}/rearm").json()["anchors"]
    assert "applied_at" not in rearmed[0] and client.post(f"{url}/nope/rearm").status_code == 404
    assert client.delete(f"{url}/{saved['id']}").json()["anchors"] == second[1:]
    assert client.delete(f"{url}/{saved['id']}").status_code == 404
    for bad in ({**anchor, "fov_deg": "wide"}, {**anchor, "target": anchor["position"]}, {"position": [1, 2]}, [1]):
        assert client.post(url, json=bad).status_code == 400, bad
    assert client.post(url, content=b"nope", headers={"content-type": "application/json"}).status_code == 400
    assert client.get("/api/splat-anchors/no-such-run").status_code == 404
    assert client.post("/api/splat-anchors/no-such-run", json=anchor).status_code == 404
    assert client.delete("/api/splat-anchors/no-such-run/x").status_code == 404


def test_splat_upgrade_job_carries_the_marked_views_in_its_params(client, monkeypatch):
    fake = dataclasses.replace(job_types.JOB_TYPES["splat-upgrade"], missing=lambda: [], command=None,
                               run=lambda d, p: {"status": "done"})
    monkeypatch.setitem(job_types.JOB_TYPES, "splat-upgrade", fake)
    anchor = {"id": "back", "position": [0.0, 4.0, 1.5], "target": [0.0, 0.0, 1.0], "fov_deg": 50.0, "note": "back"}
    r = client.post("/api/jobs", json={"type": "splat-upgrade", "subject": {"runs": [FIXTURE_RUN]},
                                       "params": {"views": 600, "steps": 60000, "anchors": [anchor]}})
    assert r.status_code == 200, r.text
    job = r.json()["jobs"][0]
    assert job["params"]["anchors"] == [anchor] and job["params"]["anchor_frac"] is None  # config.toml decides the share
    p = {"views": 600, "steps": 60000}
    assert appmod._job_key("splat-upgrade", FIXTURE_RUN, {**p, "anchors": [anchor]}) != appmod._job_key(
        "splat-upgrade", FIXTURE_RUN, {**p, "anchors": [{**anchor, "id": "x2"}]})  # other marked views are another job
    for bad in ([{**anchor, "fov_deg": None}], [{"id": "no"}], "back"):
        r = client.post("/api/jobs", json={"type": "splat-upgrade", "subject": {"runs": [FIXTURE_RUN]},
                                           "params": {"anchors": bad}})
        assert r.status_code == 400 and "anchors" in r.json()["error"], bad


SHARE_SHELL = ("<html><head><title>SuperSplat Viewer</title></head><body>"
               "<script>const o={noanim: url.searchParams.has('noanim'),};</script></body></html>")


def _finished_splat(repo, fake_tool, monkeypatch):
    """A finished splat under the fixture run, with a fake splat-transform that writes a small viewer page."""
    import sys
    from blenderbench import splat_share
    splat = repo / "runs" / FIXTURE_RUN / "splat"
    for level, size in enumerate((4000, 500)):
        d = splat / "lod" / f"{level}_0"
        d.mkdir(parents=True, exist_ok=True)
        (d / "means.webp").write_bytes(b"x" * size)
    (splat / "lod" / "lod-meta.json").write_text(json.dumps({"filenames": ["0_0/meta.json", "1_0/meta.json"], "counts": [1000, 250]}))
    (splat / "status.json").write_text(json.dumps({"stage": "done", "quality": "ok"}))
    tool = fake_tool / "fake_tool.py"
    tool.write_text("import sys\na = sys.argv[1:]\nopen(a[-1], 'w').write(%r)\ncalls = open(%r, 'a'); calls.write('x'); calls.close()\n"
                    % (SHARE_SHELL, str(fake_tool / "calls.txt")))
    monkeypatch.setattr(splat_share, "find_splat_transform", lambda: [sys.executable, str(tool)])
    monkeypatch.setattr(appmod, "_SHARE_PACKS", appmod.splat_share_pack.SharePacks())
    return fake_tool / "calls.txt"


def _wait_share(client, run, state="ready"):
    deadline = time.time() + 20
    while time.time() < deadline:
        body = client.get(f"/api/runs/{run}/splat-html").json()
        if body["state"] == state:
            return body
        time.sleep(0.05)
    raise AssertionError(f"never {state}: {body}")


def test_run_videos_download_as_attachments_named_for_the_run(client, repo):
    renders = repo / "runs" / FIXTURE_RUN / "renders"
    (renders / "animation.webm").write_bytes(b"webm")
    plain = client.get(f"/runs/{FIXTURE_RUN}/renders/animation.webm")
    assert plain.status_code == 200 and "content-disposition" not in plain.headers  # inline playback untouched
    dl = client.get(f"/runs/{FIXTURE_RUN}/renders/animation.webm?download=1")
    assert dl.status_code == 200 and dl.content == b"webm"
    expected = appmod.share_filename(FIXTURE_RUN)[:-5]
    assert dl.headers["content-disposition"] == (
        f"attachment; filename=\"{expected}__animation.webm\"; filename*=UTF-8''{expected}__animation.webm")
    # a range request (a player or a resumed download) is saved under the same name
    part = client.get(f"/runs/{FIXTURE_RUN}/renders/animation.webm?download=1", headers={"Range": "bytes=0-1"})
    assert part.status_code == 206 and part.content == b"we"
    assert part.headers["content-disposition"] == dl.headers["content-disposition"]
    assert "content-disposition" not in client.get(f"/runs/{FIXTURE_RUN}/renders/nope.webm?download=1").headers


def test_splat_html_needs_a_run_and_a_finished_splat(client):
    assert client.get("/api/runs/no-such-run/splat-html").status_code == 404
    assert client.post("/api/runs/no-such-run/splat-html").status_code == 404
    status = client.get(f"/api/runs/{FIXTURE_RUN}/splat-html")
    assert status.status_code == 200 and status.json()["state"] == "unavailable" and status.json()["reason"] == "no splat"
    for r in (client.post(f"/api/runs/{FIXTURE_RUN}/splat-html"), client.get(f"/api/runs/{FIXTURE_RUN}/splat-html/file")):
        assert r.status_code == 404 and "no splat" in r.json()["error"] and r.json()["code"] == "no-splat"


def test_splat_html_says_so_when_splat_transform_is_missing(client, repo, tmp_path, monkeypatch):
    from blenderbench import splat_share
    _finished_splat(repo, tmp_path, monkeypatch)

    def missing():
        raise splat_share.ShareError("splat-transform is not installed (scripts/install-runner-tools.ps1)")

    monkeypatch.setattr(splat_share, "find_splat_transform", missing)
    r = client.post(f"/api/runs/{FIXTURE_RUN}/splat-html")
    assert r.status_code == 503 and r.json()["code"] == "tool-missing" and "not installed" in r.json()["error"]


def test_splat_html_packs_in_the_background_then_serves_the_cached_file_named_for_the_run(client, repo, tmp_path, monkeypatch):
    calls = _finished_splat(repo, tmp_path, monkeypatch)
    assert client.get(f"/api/runs/{FIXTURE_RUN}/splat-html/file").status_code == 404  # not packed yet
    assert client.get(f"/api/runs/{FIXTURE_RUN}/splat-html").json()["state"] == "none"
    first = client.post(f"/api/runs/{FIXTURE_RUN}/splat-html")
    assert first.status_code == 202 and first.json()["state"] in ("packing", "ready")
    ready = _wait_share(client, FIXTURE_RUN)
    assert ready["cached"] is True and ready["filename"].endswith(".html") and ready["bytes"] > 0
    second = client.post(f"/api/runs/{FIXTURE_RUN}/splat-html")  # cached: instant, no second pack
    assert second.status_code == 200 and second.json()["state"] == "ready"
    assert calls.read_text() == "x"
    r = client.get(f"/api/runs/{FIXTURE_RUN}/splat-html/file")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/html")
    assert f'filename="{ready["filename"]}"' in r.headers["content-disposition"]
    assert "id=\"bb-title\"" in r.text and "<title>" in r.text


def test_splat_html_reports_a_failed_pack_and_retries(client, repo, tmp_path, monkeypatch):
    import sys
    from blenderbench import splat_share
    _finished_splat(repo, tmp_path, monkeypatch)
    bad = tmp_path / "bad_tool.py"
    bad.write_text("import sys\nsys.exit(3)\n")
    good = splat_share.find_splat_transform
    monkeypatch.setattr(splat_share, "find_splat_transform", lambda: [sys.executable, str(bad)])
    client.post(f"/api/runs/{FIXTURE_RUN}/splat-html")
    failed = _wait_share(client, FIXTURE_RUN, "failed")
    assert "splat-transform failed" in failed["error"]
    monkeypatch.setattr(splat_share, "find_splat_transform", good)
    client.post(f"/api/runs/{FIXTURE_RUN}/splat-html")
    assert _wait_share(client, FIXTURE_RUN)["state"] == "ready"


def test_two_racing_splat_html_starts_pack_once(repo, tmp_path):
    run = repo / "runs" / FIXTURE_RUN
    gate, entered, packs = threading.Event(), threading.Event(), []

    def slow_pack(*a, **k):
        packs.append(1)
        entered.set()
        gate.wait(10)

    from blenderbench import splat_share
    sp = appmod.splat_share_pack.SharePacks(pack=slow_pack, tool_check=lambda: None)
    cfg = object()
    orig = (splat_share.finished_splat, splat_share.cached_share)
    splat_share.finished_splat = lambda r: None
    splat_share.cached_share = lambda *a, **k: None
    try:
        results = []
        threads = [threading.Thread(target=lambda: results.append(sp.start(run, cfg, 30))) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        assert entered.wait(5)
        gate.set()
    finally:
        splat_share.finished_splat, splat_share.cached_share = orig
    assert len(packs) == 1 and all(r["state"] == "packing" for r in results)


def test_a_failed_pack_is_forgotten_after_the_retry_window(repo, monkeypatch):
    from blenderbench import splat_share
    run = repo / "runs" / FIXTURE_RUN
    monkeypatch.setattr(splat_share, "finished_splat", lambda r: None)
    monkeypatch.setattr(splat_share, "cached_share", lambda *a, **k: None)

    def boom(*a, **k):
        raise RuntimeError("nope")

    sp = appmod.splat_share_pack.SharePacks(pack=boom, tool_check=lambda: None)
    sp.start(run, object(), 30)
    deadline = time.time() + 5
    while sp.status(run, object(), 30)["state"] != "failed" and time.time() < deadline:
        time.sleep(0.02)
    assert sp.status(run, object(), 30)["error"] == "nope"
    for pack in sp._packs.values():
        pack.finished -= appmod.splat_share_pack.RETRY_WINDOW_S + 1
    assert sp.status(run, object(), 30)["state"] == "none" and sp._packs == {}


def test_console_start_sweeps_orphan_share_leftovers(repo, tmp_path, monkeypatch):
    stale = repo / "runs" / FIXTURE_RUN / "splat" / "share"
    stale.mkdir(parents=True)
    (stale / "abc.html.part").write_text("half")
    old = time.time() - 7200
    os.utime(stale / "abc.html.part", (old, old))
    (stale / "fresh.html.part").write_text("half")  # may belong to a pack running right now
    (stale / "keep.html").write_text("done")
    removed = appmod.splat_share_pack.sweep_leftovers(repo / "runs")
    assert [p.name for p in removed if p.suffix == ".part"] == ["abc.html.part"]
    assert not (stale / "abc.html.part").exists() and (stale / "fresh.html.part").exists() and (stale / "keep.html").exists()


def test_hourly_kept_render_sweep_spares_running_and_queued_upgrade_runs(client, monkeypatch, tmp_path):
    from blenderbench import splat
    root = tmp_path / "work"
    monkeypatch.setenv(splat.WORK_DIR_ENV, str(root))
    for name in ("busy__run", "queued__run", "idle__run"):
        ds = root / name / "dataset"
        ds.mkdir(parents=True)
        (ds / splat.KEPT_MARKER).write_text(json.dumps({"kept_at": "2026-01-01T00:00:00+00:00", "run_id": name,
                                                        "bytes": 40 * 1024 ** 3, "files": 1}))
    running = appmod.Job(id="j-run", type="splat", status="running", subject={"run_id": "busy__run"}, run_id="busy__run")
    queued = appmod.Job(id="j-up", type="splat-upgrade", status="pending", subject={"run_id": "queued__run"})
    monkeypatch.setattr(appmod, "_running_jobs", lambda: [running])
    monkeypatch.setattr(appmod, "_PENDING", [queued])
    assert appmod._sweep_kept_renders() == ["idle__run"]  # 120 GB, all long unused: only the free run is swept
    assert (root / "busy__run" / "dataset").exists() and (root / "queued__run" / "dataset").exists()
    # the timer loop sweeps once, then stops on the event
    stop = threading.Event()
    stop.set()
    calls = []
    monkeypatch.setattr(appmod, "_sweep_kept_renders", lambda: calls.append(1) or [])
    appmod._kept_renders_sweep_loop(stop, 3600)
    assert calls == [1]


def test_run_files_never_ship_runner_only_splat_files(client, repo):
    run_dir = repo / "runs" / FIXTURE_RUN
    out = run_dir / "splat"
    for rel in ("status.json", "views.json", "train.json", "sky_equirect.png", "lod/lod-meta.json",
                "lod/0_0/means_l.webp", "model.ply", "work/dataset/images/view_0000.png",
                "lod.partial/lod-meta.json"):
        (out / rel).parent.mkdir(parents=True, exist_ok=True)
        (out / rel).write_bytes(b"x")
    paths = {f["path"] for f in client.get(f"/api/runs/{FIXTURE_RUN}/files").json()["files"]}
    assert {"splat/status.json", "splat/views.json", "splat/train.json", "splat/sky_equirect.png",
            "splat/lod/lod-meta.json", "splat/lod/0_0/means_l.webp"} <= paths
    assert not any(p.startswith(("splat/work/", "splat/lod.partial/")) or p == "splat/model.ply" for p in paths)


def test_jobs_runs_all_for_splat_picks_status_ok_runs_only(client, repo, monkeypatch):
    fake = dataclasses.replace(job_types.JOB_TYPES["splat"], missing=lambda: [], command=None,
                               run=lambda d, p: {"status": "done"})
    monkeypatch.setitem(job_types.JOB_TYPES, "splat", fake)
    bad = repo / "runs" / "failed-run"
    bad.mkdir()
    (bad / "metrics.json").write_text(json.dumps({**FIXTURE_METRICS, "run_id": "failed-run",
                                                  "status": "error"}), encoding="utf-8")
    (bad / "scene.glb").write_bytes(b"glTF fake")
    r = client.post("/api/jobs", json={"type": "splat", "subject": {"runs": "all"}})
    assert r.status_code == 200, r.text
    assert [j["run_id"] for j in r.json()["jobs"]] == [FIXTURE_RUN]


def test_job_command_passes_the_job_id(tmp_path):
    argv = job_types.JOB_TYPES["splat"].command(tmp_path, {}, tmp_path / "j42.result.json")
    assert argv[argv.index("--job-id") + 1] == "j42"


def test_fingerprint_ignores_runner_only_splat_files(repo):
    from console import lan_sync
    run_dir = repo / "runs" / FIXTURE_RUN
    before = lan_sync._compute_fingerprint(run_dir)
    (run_dir / "splat" / "work" / "logs").mkdir(parents=True)
    (run_dir / "splat" / "work" / "logs" / "views.log").write_text("x")
    (run_dir / "splat" / "model.ply").write_bytes(b"ply")
    assert lan_sync._compute_fingerprint(run_dir) == before
    (run_dir / "splat" / "status.json").write_text("{}")
    assert lan_sync._compute_fingerprint(run_dir) != before



# --- Named key slots (several keys per route, one active) --------------------

SLOT_KEY_A = "fake-anthropic-slot-main"
SLOT_KEY_B = "fake-anthropic-slot-second"


@pytest.fixture
def fake_dpapi(monkeypatch):
    monkeypatch.delenv("BLENDERBENCH_ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setattr(appmod.runner_secrets, "_protect_with_dpapi", lambda v: "dpapi:" + v[::-1])
    monkeypatch.setattr(appmod.runner_secrets, "_unprotect_with_dpapi",
                        lambda b: b.strip()[len("dpapi:"):][::-1])


def test_key_slot_routes_add_choose_and_list_without_echoing(client, fake_dpapi):
    assert client.post("/api/settings/anthropic", json={"api_key": SLOT_KEY_A}).status_code == 200
    added = client.post("/api/settings/anthropic/keys",
                        json={"name": "Anthropic 200", "api_key": SLOT_KEY_B, "allowance_usd": 200})
    assert added.status_code == 200
    body = added.json()
    assert SLOT_KEY_B not in added.text and SLOT_KEY_A not in added.text
    second = next(s for s in body["slots"] if s["name"] == "Anthropic 200")
    assert second["allowance_usd"] == 200 and second["active"] is False
    assert os.environ["BLENDERBENCH_ANTHROPIC_API_KEY"] == SLOT_KEY_A

    chosen = client.post(f"/api/settings/anthropic/keys/{second['id']}/activate")
    assert chosen.status_code == 200 and chosen.json()["active"] == second["id"]
    assert os.environ["BLENDERBENCH_ANTHROPIC_API_KEY"] == SLOT_KEY_B

    health = client.get("/api/health")
    assert SLOT_KEY_B not in health.text and SLOT_KEY_A not in health.text
    assert health.json()["key_slots"]["anthropic"]["active"] == second["id"]
    listed = client.get("/api/settings/keys").json()["routes"]["anthropic"]
    assert [s["name"] for s in listed["slots"]] == ["Anthropic", "Anthropic 200"]


def test_key_slot_routes_rename_allowance_and_delete(client, fake_dpapi):
    client.post("/api/settings/anthropic", json={"api_key": SLOT_KEY_A})
    patched = client.put("/api/settings/anthropic/keys/default",
                         json={"name": "Anthropic main", "allowance_usd": 100})
    assert patched.status_code == 200
    assert patched.json()["slots"][0] == {"id": "default", "name": "Anthropic main",
                                          "allowance_usd": 100.0, "persisted": True, "active": True}
    bad = client.put("/api/settings/anthropic/keys/default", json={"allowance_usd": -5})
    assert bad.status_code == 422
    assert client.delete("/api/settings/anthropic/keys/missing").status_code == 404
    assert client.post("/api/settings/nonsense/keys",
                       json={"name": "x", "api_key": SLOT_KEY_B}).status_code == 404
    gone = client.delete("/api/settings/anthropic/keys/default")
    assert gone.status_code == 200 and gone.json()["slots"] == []
    assert "BLENDERBENCH_ANTHROPIC_API_KEY" not in os.environ


def test_key_slot_routes_refuse_changing_the_active_key_mid_eval(client, fake_dpapi, monkeypatch):
    client.post("/api/settings/anthropic", json={"api_key": SLOT_KEY_A})
    added = client.post("/api/settings/anthropic/keys",
                        json={"name": "Anthropic 200", "api_key": SLOT_KEY_B}).json()
    second = next(s["id"] for s in added["slots"] if s["name"] == "Anthropic 200")
    monkeypatch.setattr(appmod, "_CURRENT", appmod.Job(id="j1", task="t", contestant="c"))

    assert client.delete("/api/settings/anthropic/keys/default").status_code == 409
    assert client.put("/api/settings/anthropic/keys/default",
                      json={"api_key": SLOT_KEY_B}).status_code == 409
    # Choosing which key the NEXT runs use is fine: the running eval holds its own.
    assert client.post(f"/api/settings/anthropic/keys/{second}/activate").status_code == 200
    assert client.delete("/api/settings/anthropic/keys/default").status_code == 200


def test_run_is_tagged_with_the_active_key_slot(repo, fake_dpapi):
    appmod.key_slots.save_provider_key("anthropic", SLOT_KEY_A)
    provider = type("P", (), {"route": "anthropic"})()
    appmod._tag_key_slot(provider)
    assert provider.key_slot == {"id": "default", "name": "Anthropic"}
    env_only = type("P", (), {"route": "openrouter"})()
    appmod._tag_key_slot(env_only)
    assert env_only.key_slot is None



def test_run_summary_names_the_runner_a_synced_run_came_from(tmp_path):
    """The Eval Lab marks each run with the runner it ran on; a run that the
    dev PC's run sync copied down says where it came from."""
    runs = tmp_path / "runs"
    for name in ("synced", "seeded", "made-here"):
        (runs / name).mkdir(parents=True)
        (runs / name / "metrics.json").write_text("{}", encoding="utf-8")
    (runs / ".sync").mkdir()
    (runs / ".sync" / "synced.json").write_text('{"runner_id": "renderbox-hub"}', encoding="utf-8")
    (runs / ".sync" / "seeded.json").write_text('{"runner_id": "renderbox-hub", "seeded": ["scene.blend"]}', encoding="utf-8")
    assert appmod._run_summary(runs / "synced")["synced_from"] == "renderbox-hub"
    assert appmod._run_summary(runs / "seeded")["synced_from"] is None
    assert appmod._run_summary(runs / "made-here")["synced_from"] is None


# --- splat-4d-probe: the opt-in ftgs tool installs itself on the first job ---------------------------------------------

def _probe_tools(repo, monkeypatch, blender="5.3.0", ftgs=None):
    """A manifest whose detection is faked: blender and ftgs report the given versions (None = missing)."""
    from console import capabilities
    fakes = {"blender": blender, "ftgs": ftgs}
    monkeypatch.setattr(capabilities, "_detect", lambda spec, root, be: fakes[spec["fake"]])
    _write_tools(repo, {
        "blender": {"version": "5.3", "match": "minor", "fix": "install Blender", "fake": "blender", "detect": {"kind": "x"}},
        "ftgs": {"version": "0.1", "match": "minor", "optional": True, "on_demand": True, "fake": "ftgs",
                 "fix": "queue a splat-4d-probe job", "detect": {"kind": "x"},
                 "install_estimate": {"download_gb": "10-12", "disk_gb": 20, "minutes": "30-60"}}})


def _fake_probe_type(monkeypatch):
    fake = dataclasses.replace(job_types.JOB_TYPES["splat-4d-probe"], command=None, run=lambda d, p: {"status": "done"})
    monkeypatch.setitem(job_types.JOB_TYPES, "splat-4d-probe", fake)


def test_probe_is_accepted_while_ftgs_is_not_installed_yet(client, repo, monkeypatch):
    _probe_tools(repo, monkeypatch)
    _fake_probe_type(monkeypatch)
    caps = client.get("/api/health").json()["capabilities"]
    assert caps["tools"]["ftgs"]["status"] == "missing" and caps["tools"]["ftgs"]["on_demand"] is True
    assert caps["job_types"]["splat-4d-probe"] == "ok"  # it installs the tool on its first run
    r = client.post("/api/jobs", json={"type": "splat-4d-probe", "subject": {"runs": [FIXTURE_RUN]},
                                       "params": {"iterations": 2500, "cams": 8}})
    assert r.status_code == 200, r.text
    job = r.json()["jobs"][0]
    assert job["type"] == "splat-4d-probe" and job["class"] == "maintenance" and job["lane"] == "blender"
    assert job["params"]["iterations"] == 2500 and job["params"]["frames"] == "mid:12"
    assert job_types.JOB_TYPES["splat-4d-probe"].preemptible
    for bad in ({"iterations": 10}, {"cams": 500}, {"nope": 1}):
        assert client.post("/api/jobs", json={"type": "splat-4d-probe", "subject": {"runs": [FIXTURE_RUN]},
                                              "params": bad}).status_code == 400, bad


def test_probe_is_still_refused_for_missing_blender_or_a_mismatched_ftgs(client, repo, monkeypatch):
    _probe_tools(repo, monkeypatch, blender=None)
    r = client.post("/api/jobs", json={"type": "splat-4d-probe", "subject": {"runs": [FIXTURE_RUN]}})
    assert r.status_code == 409
    assert "blender" in r.json()["error"] and "ftgs" not in r.json()["error"]  # a missing ftgs is not a reason
    _probe_tools(repo, monkeypatch, ftgs="0.0.9")
    r = client.post("/api/jobs", json={"type": "splat-4d-probe", "subject": {"runs": [FIXTURE_RUN]}})
    assert r.status_code == 409 and "ftgs (mismatch" in r.json()["error"]
    assert client.get("/api/health").json()["capabilities"]["job_types"]["splat-4d-probe"].startswith("missing")


def test_probe_endpoint_reports_eligibility_tool_and_the_last_result(client, repo, monkeypatch):
    _probe_tools(repo, monkeypatch)
    assert client.get("/api/splat4d-probe/no-such-run").status_code == 404
    info = client.get(f"/api/splat4d-probe/{FIXTURE_RUN}").json()
    assert info["eligible"] is False and "scene.blend" in info["reason"] and info["summary"] is None and info["job"] is None
    assert info["tool"]["status"] == "missing" and info["missing"] == []
    assert info["defaults"]["iterations"] == 2000 and info["defaults"]["res"] == 512
    run_dir = repo / "runs" / FIXTURE_RUN
    (run_dir / "scene.blend").write_bytes(b"BLENDER")
    out = run_dir / "splat4d" / "probe"
    out.mkdir(parents=True)
    (out / "summary.json").write_text(json.dumps({"verdict": "pass", "ms_per_step": 212.5, "vram_peak_mb": 5100}), encoding="utf-8")
    (out / "status.json").write_text(json.dumps({"stage": "done", "verdict": "pass"}), encoding="utf-8")
    info = client.get(f"/api/splat4d-probe/{FIXTURE_RUN}").json()
    assert info["eligible"] is True and info["reason"] is None
    assert info["summary"]["verdict"] == "pass" and info["status"]["stage"] == "done"
    _fake_probe_type(monkeypatch)
    client.post("/api/jobs", json={"type": "splat-4d-probe", "subject": {"runs": [FIXTURE_RUN]}})
    queued = client.get(f"/api/splat4d-probe/{FIXTURE_RUN}").json()["job"]
    assert queued and queued["type"] == "splat-4d-probe"


def test_probe_jobs_are_gpu_gated_and_hold_the_run_sync_gate_because_they_write_synced_files():
    from console import quiet_hours
    assert quiet_hours.gated("splat-4d-probe")
    assert "splat-4d-probe" not in appmod.GATE_EXEMPT_JOB_TYPES and "splat" in appmod.GATE_EXEMPT_JOB_TYPES


def test_probe_refuses_runs_all_because_each_probe_is_hours_of_gpu(client, repo, monkeypatch):
    _probe_tools(repo, monkeypatch)
    _fake_probe_type(monkeypatch)
    r = client.post("/api/jobs", json={"type": "splat-4d-probe", "subject": {"runs": "all"}})
    assert r.status_code == 400 and "name the runs" in r.json()["error"]


# --- splat-4d: the full 4D job ----------------------------------------------------------------------------------------

def _full4d_tools(repo, monkeypatch):
    from console import capabilities
    fakes = {"blender": "5.3.0", "ftgs": None, "brush": "0.3.0", "node": "22.0.0", "splat-transform": "3.12.0"}
    monkeypatch.setattr(capabilities, "_detect", lambda spec, root, be: fakes[spec["fake"]])
    tools = {name: {"version": v.rsplit(".", 1)[0] if v else "0.1", "match": "minor", "fix": "x", "fake": name,
                    "detect": {"kind": "x"}} for name, v in fakes.items()}
    tools["ftgs"].update(optional=True, on_demand=True)
    _write_tools(repo, tools)


def test_full_4d_job_is_accepted_and_refuses_runs_all(client, repo, monkeypatch):
    _full4d_tools(repo, monkeypatch)
    fake = dataclasses.replace(job_types.JOB_TYPES["splat-4d"], command=None, run=lambda d, p: {"status": "done"})
    monkeypatch.setitem(job_types.JOB_TYPES, "splat-4d", fake)
    r = client.post("/api/jobs", json={"type": "splat-4d", "subject": {"runs": [FIXTURE_RUN]},
                                       "params": {"max_train_hours": 3.0}})
    assert r.status_code == 200, r.text
    job = r.json()["jobs"][0]
    assert job["class"] == "maintenance" and job["lane"] == "blender" and job["params"]["iterations"] == 25000
    assert job["params"]["max_train_hours"] == 3.0 and job["params"]["background"] is True
    r = client.post("/api/jobs", json={"type": "splat-4d", "subject": {"runs": "all"}})
    assert r.status_code == 400
    from console import quiet_hours
    assert quiet_hours.gated("splat-4d") and "splat-4d" not in appmod.GATE_EXEMPT_JOB_TYPES


def test_full_4d_endpoint_reports_results_videos_probe_and_budget(client, repo, monkeypatch):
    _full4d_tools(repo, monkeypatch)
    assert client.get("/api/splat4d/no-such-run").status_code == 404
    run_dir = repo / "runs" / FIXTURE_RUN
    (run_dir / "scene.blend").write_bytes(b"BLENDER")
    info = client.get(f"/api/splat4d/{FIXTURE_RUN}").json()
    assert info["eligible"] is True and info["summary"] is None and info["files"] == {} and info["probe"] is None
    assert 3.0 < info["budget"]["total_h"] < 6.0 and info["defaults"]["res"] == 1024
    # a finished job: videos, posters, per-frame PSNR and the probe's verdict
    out = run_dir / "splat4d"
    (out / "video").mkdir(parents=True)
    for name in ("orbit_compare.mp4", "orbit_compare.poster.png", "hero_compare.mp4"):
        (out / "video" / name).write_bytes(b"x")
    (out / "frames.json").write_text(json.dumps({"frames": [{"frame": 1, "orbit": 30.0}],
                                                 "kinds": {"orbit": {"psnr_mean": 30.0}}}), encoding="utf-8")
    (out / "summary.json").write_text(json.dumps({"verdict": "done", "psnr": {"orbit": 30.0}}), encoding="utf-8")
    (out / "probe").mkdir()
    (out / "probe" / "summary.json").write_text(json.dumps({"verdict": "pass", "ms_per_step": 132.3}), encoding="utf-8")
    info = client.get(f"/api/splat4d/{FIXTURE_RUN}").json()
    assert info["files"]["orbit_video"] == f"runs/{FIXTURE_RUN}/splat4d/video/orbit_compare.mp4"
    assert info["files"]["orbit_poster"].endswith("orbit_compare.poster.png") and "hero_poster" not in info["files"]
    assert info["frames"] == [{"frame": 1, "orbit": 30.0}] and info["kinds"]["orbit"]["psnr_mean"] == 30.0
    assert info["probe"]["verdict"] == "pass" and info["summary"]["verdict"] == "done"
    # the capture says nothing moves: not eligible, with the reason
    (run_dir / "renders").mkdir(exist_ok=True)
    (run_dir / "renders" / "capture_result.json").write_text(json.dumps({"no_motion": True}), encoding="utf-8")
    info = client.get(f"/api/splat4d/{FIXTURE_RUN}").json()
    assert info["eligible"] is False and "nothing in the scene moves" in info["reason"]


def test_probe_endpoint_reports_the_administrator_only_prerequisites(client, repo, monkeypatch):
    from blenderbench import ftgs_tool
    _probe_tools(repo, monkeypatch)
    cmd = 'powershell -NoProfile -ExecutionPolicy Bypass -File "install-ftgs-prereqs.ps1"'
    monkeypatch.setattr(ftgs_tool, "prereq_status", lambda *a, **k: {
        "ok": False, "cuda": None, "vcvars": "v", "missing": ["CUDA toolkit 12.8 or newer (nvcc)"], "command": cmd})
    info = client.get(f"/api/splat4d-probe/{FIXTURE_RUN}").json()
    assert info["prereqs"] == {"ok": False, "missing": ["CUDA toolkit 12.8 or newer (nvcc)"], "command": cmd}
    assert info["prereqs_note"] is None or "download_gb" in info["prereqs_note"]
    monkeypatch.setattr(ftgs_tool, "installed_info", lambda root=None: {"openftgs": "0.1.0"})
    assert client.get(f"/api/splat4d-probe/{FIXTURE_RUN}").json()["prereqs"] is None  # installed: nothing for an administrator to do
