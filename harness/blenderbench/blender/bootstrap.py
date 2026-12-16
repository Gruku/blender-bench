"""Start Blender Lab's official MCP v1.0.0 addon runtime inside Blender.

The official extension archive is vendored verbatim. This bootstrap verifies
and extracts it for factory-startup evals, loads its package without touching
the operator's Blender profile, and starts its interactive loopback server.

Usage: blender [file.blend] --online-mode --python bootstrap.py -- --mcp-port 9876
"""
import hashlib
import importlib.util
import os
import shutil
import sys
import tomllib
import zipfile
from pathlib import Path

import bpy


OFFICIAL_MCP_VERSION = "1.0.0"
OFFICIAL_ADDON_ARCHIVE = (
    Path(__file__).resolve().parents[2]
    / "vendor" / "blender_mcp_official" / "mcp-1.0.0.zip"
)
OFFICIAL_ADDON_SHA256 = (
    "838c3449f01015c861290658ae67f122f0846f7882f60a5dfda0ef7e6a9b8403"
)


def _cli_arg(name: str, default: str) -> str:
    argv = sys.argv
    if "--" not in argv:
        return default
    tail = argv[argv.index("--") + 1:]
    if name in tail:
        return tail[tail.index(name) + 1]
    return default


def _addon_root() -> Path:
    configured = os.environ.get("BENCH_MCP_ADDON_DIR")
    root = (
        Path(configured).resolve()
        if configured
        else Path(__file__).resolve().parents[3]
        / ".runner" / "blender-mcp-v1.0.0" / "addon"
    )
    digest = hashlib.sha256(OFFICIAL_ADDON_ARCHIVE.read_bytes()).hexdigest()
    if digest != OFFICIAL_ADDON_SHA256:
        raise RuntimeError("Official Blender MCP addon archive failed SHA-256 validation")

    if not _archive_tree_matches(root):
        _extract_atomically(root)
    manifest = root / "blender_manifest.toml"
    try:
        metadata = tomllib.loads(manifest.read_text(encoding="utf-8"))
    except Exception as exc:
        raise RuntimeError("Extracted official Blender MCP manifest is invalid") from exc
    if (
        metadata.get("id") != "mcp"
        or metadata.get("version") != OFFICIAL_MCP_VERSION
        or metadata.get("maintainer") != "Blender Lab"
        or metadata.get("blender_version_min") != "5.1.0"
    ):
        raise RuntimeError("Extracted Blender MCP addon is not the official v1.0.0 release")
    return root


def _archive_tree_matches(root: Path) -> bool:
    try:
        resolved_root = root.resolve()
        with zipfile.ZipFile(OFFICIAL_ADDON_ARCHIVE) as archive:
            for member in archive.infolist():
                destination = (root / member.filename).resolve()
                if destination != resolved_root and resolved_root not in destination.parents:
                    return False
                if member.is_dir():
                    if not destination.is_dir():
                        return False
                    continue
                if not destination.is_file():
                    return False
                if hashlib.sha256(destination.read_bytes()).digest() != hashlib.sha256(
                    archive.read(member)
                ).digest():
                    return False
    except (OSError, zipfile.BadZipFile):
        return False
    return True


def _extract_atomically(root: Path) -> None:
    root.parent.mkdir(parents=True, exist_ok=True)
    staging = root.with_name(f".{root.name}.staging-{os.getpid()}")
    previous = root.with_name(f".{root.name}.previous-{os.getpid()}")
    shutil.rmtree(staging, ignore_errors=True)
    shutil.rmtree(previous, ignore_errors=True)
    resolved_staging = staging.resolve()
    with zipfile.ZipFile(OFFICIAL_ADDON_ARCHIVE) as archive:
        for member in archive.infolist():
            destination = (staging / member.filename).resolve()
            if destination != resolved_staging and resolved_staging not in destination.parents:
                raise RuntimeError("Official Blender MCP addon archive contains an unsafe path")
        archive.extractall(staging)
    if not _archive_tree_matches(staging):
        shutil.rmtree(staging, ignore_errors=True)
        raise RuntimeError("Official Blender MCP addon extraction failed validation")
    try:
        if root.exists():
            root.replace(previous)
        staging.replace(root)
    except OSError:
        if not root.exists() and previous.exists():
            previous.replace(root)
        raise
    finally:
        shutil.rmtree(staging, ignore_errors=True)
        shutil.rmtree(previous, ignore_errors=True)


def _load_official_addon():
    root = _addon_root()
    spec = importlib.util.spec_from_file_location(
        "blender_mcp_addon",
        root / "__init__.py",
        submodule_search_locations=[str(root)],
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("Could not load the official Blender MCP addon package")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def main() -> None:
    port = int(_cli_arg("--mcp-port", "9876"))
    addon = _load_official_addon()

    def _start():
        # Dismiss the startup splash before screenshots. Never replace a task's
        # supplied blend file.
        if not bpy.data.filepath:
            try:
                bpy.ops.wm.read_homefile(use_factory_startup=True, use_splash=False)
            except Exception as exc:
                print(f"[blenderbench] splash dismiss failed: {exc}", flush=True)

        # Eval scenes start empty; start_blend tasks keep their authored scene.
        if not bpy.data.filepath:
            try:
                for obj in list(bpy.data.objects):
                    bpy.data.objects.remove(obj, do_unlink=True)
            except Exception as exc:
                print(f"[blenderbench] empty-scene strip failed: {exc}", flush=True)

        if not bpy.app.online_access:
            raise RuntimeError(
                "Official Blender MCP requires online access; launch Blender with --online-mode"
            )

        server = addon.mcp_to_blender_server
        interactive = __import__(
            "blender_mcp_addon.execute_interactive", fromlist=["run"]
        )
        if server.is_running():
            server.stop()
        server.timer_internal_vars_calc(active=0.05, idle=1.0, idle_delay=5.0)
        server.start("localhost", port)
        if not bpy.app.timers.is_registered(interactive.run):
            bpy.app.timers.register(
                interactive.run,
                first_interval=server.TIMER_INTERVAL_ACTIVE,
                persistent=True,
            )
        print(
            f"[blenderbench] official Blender Lab MCP {OFFICIAL_MCP_VERSION} "
            f"listening on localhost:{port}",
            flush=True,
        )
        return None

    bpy.app.timers.register(_start, first_interval=1.0)


main()
