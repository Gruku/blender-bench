"""Readiness and provenance checks for the packaged Blender Lab MCP runtime."""
from __future__ import annotations

import base64
import ast
import csv
import hashlib
import json
import os
import tomllib
import zipfile
from email.parser import Parser
from pathlib import Path
from urllib.parse import unquote, urlparse


OFFICIAL_MCP_VERSION = "1.0.0"
OFFICIAL_ADDON_SHA256 = "838c3449f01015c861290658ae67f122f0846f7882f60a5dfda0ef7e6a9b8403"
OFFICIAL_SERVER_SHA256 = "93b070b1df82f57b1e7678b88b6bae28d06f105cd23ff6a4e0cc5f538bee2450"


def _sha256(path: Path) -> str | None:
    try:
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return None


def _archive_tree_matches(
    archive_path: Path,
    root: Path,
    *,
    allowed_extra_roots: frozenset[str] = frozenset(),
    verified_suffixes: frozenset[str] | None = None,
) -> bool:
    """Require official runtime source files to exist unmodified in *root*.

    The add-on is tiny and verifies every member. The server bundle can focus
    on executable/config source suffixes; its thousands of static manual pages
    cannot affect the bridge process and would make a health probe take many
    seconds on Windows. Extra executable files are still rejected.
    """
    try:
        resolved_root = root.resolve()
        archived_files: set[tuple[str, ...]] = set()
        with zipfile.ZipFile(archive_path) as archive:
            for member in archive.infolist():
                target = (root / member.filename).resolve()
                if target != resolved_root and resolved_root not in target.parents:
                    return False
                if member.is_dir():
                    if not target.is_dir():
                        return False
                    continue
                if verified_suffixes is not None and target.suffix not in verified_suffixes:
                    continue
                archived_files.add(Path(member.filename).parts)
                if not target.is_file():
                    return False
                expected = hashlib.sha256(archive.read(member)).digest()
                actual = hashlib.sha256(target.read_bytes()).digest()
                if actual != expected:
                    return False
        for candidate in root.rglob("*"):
            if not candidate.is_file():
                continue
            relative = candidate.relative_to(root)
            if relative.parts in archived_files:
                continue
            if relative.parts and relative.parts[0] in allowed_extra_roots:
                continue
            if "__pycache__" in relative.parts and candidate.suffix in {".pyc", ".pyo"}:
                continue
            if verified_suffixes is None or candidate.suffix in (
                verified_suffixes | frozenset({".pyc", ".pyo", ".pyd", ".pth", ".dll"})
            ):
                return False
    except (OSError, KeyError, zipfile.BadZipFile):
        return False
    return True


def _read_addon_manifest(path: Path) -> dict:
    try:
        value = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _read_server_manifest(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _file_url_path(value: str) -> Path | None:
    parsed = urlparse(value)
    if parsed.scheme != "file":
        return None
    raw = unquote(parsed.path)
    if os.name == "nt" and raw.startswith("/"):
        raw = raw[1:]
    try:
        return Path(raw).resolve()
    except OSError:
        return None


def _bridge_install_verified(server_root: Path, bridge: Path) -> bool:
    dist_info = (
        server_root / ".venv" / "Lib" / "site-packages"
        / "blender_mcp-1.0.0.dist-info"
    )
    try:
        metadata = Parser().parsestr(
            (dist_info / "METADATA").read_text(encoding="utf-8")
        )
        direct_url = json.loads(
            (dist_info / "direct_url.json").read_text(encoding="utf-8")
        )
        rows = list(csv.reader(
            (dist_info / "RECORD").read_text(encoding="utf-8").splitlines()
        ))
    except (OSError, json.JSONDecodeError, csv.Error):
        return False
    if not isinstance(direct_url, dict):
        return False
    dir_info = direct_url.get("dir_info")
    if not isinstance(dir_info, dict) or dir_info.get("editable") is not True:
        return False
    if metadata.get("Name") != "blender-mcp" or metadata.get("Version") != OFFICIAL_MCP_VERSION:
        return False
    if _file_url_path(str(direct_url.get("url", ""))) != server_root.resolve():
        return False

    required = {
        "../../Scripts/blender-mcp.exe",
        "__editable__.blender_mcp-1.0.0.pth",
        "__editable___blender_mcp_1_0_0_finder.py",
        "blender_mcp-1.0.0.dist-info/METADATA",
        "blender_mcp-1.0.0.dist-info/direct_url.json",
    }
    paths = {row[0] for row in rows if row}
    if not required.issubset(paths):
        return False
    venv_root = (server_root / ".venv").resolve()
    site_packages = dist_info.parent
    for row in rows:
        if len(row) < 3 or not row[0]:
            return False
        if not row[1]:
            if row[0] != "blender_mcp-1.0.0.dist-info/RECORD":
                return False
            continue
        if not row[1].startswith("sha256="):
            return False
        try:
            target = (site_packages / row[0]).resolve()
            if target != venv_root and venv_root not in target.parents:
                return False
            content = target.read_bytes()
            digest = hashlib.sha256(content).digest()
            encoded = base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")
            if int(row[2]) != len(content) or row[1] != f"sha256={encoded}":
                return False
        except (OSError, ValueError):
            return False

    pth = site_packages / "__editable__.blender_mcp-1.0.0.pth"
    finder = site_packages / "__editable___blender_mcp_1_0_0_finder.py"
    try:
        if pth.read_text(encoding="utf-8").strip() != (
            "import __editable___blender_mcp_1_0_0_finder; "
            "__editable___blender_mcp_1_0_0_finder.install()"
        ):
            return False
        tree = ast.parse(finder.read_text(encoding="utf-8"))
        mapping = None
        for node in tree.body:
            if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                if node.target.id == "MAPPING":
                    mapping = ast.literal_eval(node.value)
                    break
        if not isinstance(mapping, dict):
            return False
        if Path(mapping.get("blmcp", "")).resolve() != (server_root / "blmcp").resolve():
            return False
    except (OSError, SyntaxError, ValueError):
        return False
    return True


def inspect_official_mcp(repo_root: Path, mcp_command: list[str]) -> dict:
    """Return a non-throwing health object for the exact packaged release."""
    vendor = repo_root / "harness" / "vendor" / "blender_mcp_official"
    addon_bundle = vendor / "mcp-1.0.0.zip"
    server_bundle = vendor / "blender-1.0.0.mcpb"
    runtime = repo_root / ".runner" / "blender-mcp-v1.0.0"
    addon_root = runtime / "addon"
    server_root = runtime / "server"
    bootstrap = repo_root / "harness" / "blenderbench" / "blender" / "bootstrap.py"
    expected_bridge = server_root / ".venv" / "Scripts" / "blender-mcp.exe"

    command = mcp_command[0] if mcp_command else None
    try:
        configured_bridge = Path(command).resolve() if command else None
    except OSError:
        configured_bridge = None
    configured_addon = os.environ.get("BENCH_MCP_ADDON_DIR")
    try:
        configured_addon_path = Path(configured_addon).resolve() if configured_addon else None
    except OSError:
        configured_addon_path = None

    addon_bundle_verified = _sha256(addon_bundle) == OFFICIAL_ADDON_SHA256
    server_bundle_verified = _sha256(server_bundle) == OFFICIAL_SERVER_SHA256
    addon_manifest = _read_addon_manifest(addon_root / "blender_manifest.toml")
    server_manifest = _read_server_manifest(server_root / "manifest.json")
    server_author = server_manifest.get("author")
    server_repository = server_manifest.get("repository")
    author_name = server_author.get("name") if isinstance(server_author, dict) else None
    repository_url = (
        server_repository.get("url") if isinstance(server_repository, dict) else None
    )
    addon_identity = (
        addon_manifest.get("id") == "mcp"
        and addon_manifest.get("version") == OFFICIAL_MCP_VERSION
        and addon_manifest.get("maintainer") == "Blender Lab"
        and addon_manifest.get("blender_version_min") == "5.1.0"
    )
    server_identity = (
        server_manifest.get("version") == OFFICIAL_MCP_VERSION
        and author_name == "Blender Lab"
        and repository_url == "https://projects.blender.org/lab/blender_mcp"
    )
    addon_verified = (
        addon_bundle_verified
        and configured_addon_path == addon_root.resolve()
        and addon_identity
        and _archive_tree_matches(addon_bundle, addon_root)
    )
    server_verified = (
        server_bundle_verified
        and server_identity
        and _archive_tree_matches(
            server_bundle,
            server_root,
            allowed_extra_roots=frozenset({".venv", "blender_mcp.egg-info"}),
            verified_suffixes=frozenset({".py", ".toml", ".json", ".lock"}),
        )
    )
    bridge_present = configured_bridge == expected_bridge.resolve() and expected_bridge.is_file()
    bridge_version = os.environ.get("BENCH_MCP_BRIDGE_VERSION")
    bridge_verified = (
        bridge_present
        and bridge_version == OFFICIAL_MCP_VERSION
        and server_verified
        and _bridge_install_verified(server_root, expected_bridge)
    )
    ready = bool(addon_verified and bridge_verified and bootstrap.is_file())

    return {
        "ready": ready,
        "distribution": "Blender Lab",
        "release": OFFICIAL_MCP_VERSION,
        "source": "https://projects.blender.org/lab/blender_mcp",
        "lifecycle": "per-eval",
        "port": 9876,
        "bridge": {
            "present": bridge_present,
            "verified": bridge_verified,
            "command": command,
            "version": bridge_version,
        },
        "addon": {
            "present": addon_root.is_dir(),
            "verified": addon_verified,
            "version": addon_manifest.get("version"),
            "maintainer": addon_manifest.get("maintainer"),
            "bundle_verified": addon_bundle_verified,
        },
        "server_bundle": {
            "present": server_bundle.is_file(),
            "verified": server_verified,
            "version": server_manifest.get("version"),
            "author": author_name,
            "bundle_verified": server_bundle_verified,
        },
        "bootstrap": {"present": bootstrap.is_file()},
    }
