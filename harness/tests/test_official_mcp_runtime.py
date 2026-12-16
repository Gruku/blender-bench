"""Provenance and bootstrap contracts for Blender Lab MCP v1.0.0."""
import hashlib
import json
import os
import subprocess
import sys
import tomllib
import zipfile
from pathlib import Path

from blenderbench.mcp_client import (
    MCP_SOCKET_TIMEOUT_S,
    _MCP_RUNTIME_HOOK,
    _mcp_server_env,
)


ROOT = Path(__file__).resolve().parents[2]
VENDOR = ROOT / "harness" / "vendor" / "blender_mcp_official"
ADDON = VENDOR / "mcp-1.0.0.zip"
SERVER = VENDOR / "blender-1.0.0.mcpb"


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_official_release_assets_are_exact_v1_artifacts():
    assert _sha256(ADDON) == "838c3449f01015c861290658ae67f122f0846f7882f60a5dfda0ef7e6a9b8403"
    assert _sha256(SERVER) == "93b070b1df82f57b1e7678b88b6bae28d06f105cd23ff6a4e0cc5f538bee2450"

    with zipfile.ZipFile(ADDON) as archive:
        manifest = tomllib.loads(archive.read("blender_manifest.toml").decode())
    assert manifest["id"] == "mcp"
    assert manifest["version"] == "1.0.0"
    assert manifest["maintainer"] == "Blender Lab"
    assert manifest["blender_version_min"] == "5.1.0"

    with zipfile.ZipFile(SERVER) as archive:
        manifest = json.loads(archive.read("manifest.json"))
    assert manifest["version"] == "1.0.0"
    assert manifest["author"]["name"] == "Blender Lab"
    assert manifest["repository"]["url"] == "https://projects.blender.org/lab/blender_mcp"


def test_mcp_server_env_prepends_runtime_hook(monkeypatch):
    monkeypatch.setenv("PYTHONPATH", "existing-entry")
    monkeypatch.delenv("BLENDERBENCH_MCP_SOCKET_TIMEOUT_S", raising=False)

    env = _mcp_server_env()

    entries = env["PYTHONPATH"].split(os.pathsep)
    assert entries[0] == str(_MCP_RUNTIME_HOOK)
    assert entries[1] == "existing-entry"
    assert env["BLENDERBENCH_MCP_SOCKET_TIMEOUT_S"] == str(MCP_SOCKET_TIMEOUT_S)
    assert (_MCP_RUNTIME_HOOK / "sitecustomize.py").is_file()


def test_mcp_server_env_without_prior_pythonpath(monkeypatch):
    monkeypatch.delenv("PYTHONPATH", raising=False)

    env = _mcp_server_env()

    assert env["PYTHONPATH"] == str(_MCP_RUNTIME_HOOK)


def test_runtime_hook_patches_blmcp_timeout_in_child_interpreter(tmp_path, monkeypatch):
    """A real child interpreter with the hook on PYTHONPATH must see 3600.

    Stands in for the official server process: any venv Python (dev ``uvx``
    bridge or the packaged runner's ``blender-mcp.exe``) imports
    ``sitecustomize`` from PYTHONPATH at startup.
    """
    helpers = tmp_path / "blmcp" / "tools_helpers"
    helpers.mkdir(parents=True)
    (tmp_path / "blmcp" / "__init__.py").write_text("", encoding="utf-8")
    (helpers / "__init__.py").write_text("", encoding="utf-8")
    (helpers / "connection.py").write_text("_TIMEOUT = 300.0\n", encoding="utf-8")

    monkeypatch.delenv("PYTHONPATH", raising=False)
    monkeypatch.delenv("BLENDERBENCH_MCP_SOCKET_TIMEOUT_S", raising=False)
    env = _mcp_server_env()
    env["PYTHONPATH"] = os.pathsep.join([env["PYTHONPATH"], str(tmp_path)])

    result = subprocess.run(
        [sys.executable, "-c",
         "from blmcp.tools_helpers import connection; print(connection._TIMEOUT)"],
        env=env, capture_output=True, text=True, timeout=60,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "3600.0"


def test_runtime_hook_honors_timeout_override(tmp_path, monkeypatch):
    helpers = tmp_path / "blmcp" / "tools_helpers"
    helpers.mkdir(parents=True)
    (tmp_path / "blmcp" / "__init__.py").write_text("", encoding="utf-8")
    (helpers / "__init__.py").write_text("", encoding="utf-8")
    (helpers / "connection.py").write_text("_TIMEOUT = 300.0\n", encoding="utf-8")

    monkeypatch.delenv("PYTHONPATH", raising=False)
    monkeypatch.setenv("BLENDERBENCH_MCP_SOCKET_TIMEOUT_S", "1234")
    env = _mcp_server_env()
    env["PYTHONPATH"] = os.pathsep.join([env["PYTHONPATH"], str(tmp_path)])

    result = subprocess.run(
        [sys.executable, "-c",
         "from blmcp.tools_helpers import connection; print(connection._TIMEOUT)"],
        env=env, capture_output=True, text=True, timeout=60,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "1234.0"


def test_runtime_hook_is_silent_in_children_without_blmcp(monkeypatch):
    """Helper processes inheriting PYTHONPATH must start clean without blmcp."""
    monkeypatch.delenv("PYTHONPATH", raising=False)
    env = _mcp_server_env()

    result = subprocess.run(
        [sys.executable, "-c", "print('ok')"],
        env=env, capture_output=True, text=True, timeout=60,
    )

    assert result.returncode == 0
    assert result.stdout.strip() == "ok"
    assert result.stderr == ""


def test_bootstrap_uses_official_addon_polling_runtime():
    source = (ROOT / "harness" / "blenderbench" / "blender" / "bootstrap.py").read_text()
    assert "mcp-1.0.0.zip" in source
    assert "addon.mcp_to_blender_server" in source
    assert "server.start" in source
    assert '"blender_mcp_addon.execute_interactive"' in source
    assert "interactive.run" in source
    assert "blendermcp.start_server" not in source


def test_mcp_server_env_passes_addon_port(monkeypatch):
    monkeypatch.delenv("BLENDER_MCP_PORT", raising=False)
    assert "BLENDER_MCP_PORT" not in _mcp_server_env()
    assert _mcp_server_env(51234)["BLENDER_MCP_PORT"] == "51234"
