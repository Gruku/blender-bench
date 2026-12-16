"""User intent: each runner reports what it can do (GPU + pinned-tool status) and refuses jobs whose
tools are missing, with the fix named. Pins live in scripts/runner-tools.json (one manifest).
"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Iterable

from .paths import harness_config_path, repo_root

_TTL_OK = 3600.0   # every tool fine: re-detect hourly
_TTL_BAD = 60.0    # something missing or mismatched: re-check soon (it may just have been installed)
_lock = threading.RLock()
_cache: dict = {"at": 0.0, "root": None, "tools": None}
_gpu: dict = {"at": 0.0, "value": None}


def _flags() -> int:
    return getattr(subprocess, "CREATE_NO_WINDOW", 0)


def manifest_path(root: Path) -> Path | None:
    for rel in ("runner-tools.json", "scripts/runner-tools.json"):
        if (root / rel).is_file():
            return root / rel
    return None


def load_manifest(root: Path) -> dict:
    path = manifest_path(root)
    if path is None:
        return {}
    return json.loads(path.read_text(encoding="utf-8")).get("tools", {})


def _blender_exe() -> Path | None:
    try:
        from blenderbench.config import load_config
        return load_config(harness_config_path()).blender_exe
    except Exception:
        return None


def _run_version(cmd: list[str], regex: str) -> str | None:
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=20,
                             creationflags=_flags()).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(regex, out or "")
    return m.group(1) if m else None


def _detect(spec: dict, root: Path, blender_exe: Path | None) -> str | None:
    d = spec["detect"]
    kind = d["kind"]
    if kind == "blender-exe":
        if blender_exe is None or not blender_exe.is_file():
            return None
        return _run_version([str(blender_exe), "--version"], r"Blender\s+(\d+\.\d+(?:\.\d+)?)")
    if kind == "exe-version":
        exe = root / d["exe"]
        if exe.is_file():
            return _run_version([str(exe), *d["args"]], d["regex"])
        found = shutil.which(d["path_fallback"]) if d.get("path_fallback") else None
        return _run_version([found, *d["args"]], d["regex"]) if found else None
    if kind == "npm-lock":
        tool = root / d["dir"]
        if not (tool / "node_modules").is_dir():
            return None
        lock = tool / "package-lock.json"
        marker = tool / "node_modules" / ".bench-lock-sha256"
        if marker.is_file() and lock.is_file():
            want = hashlib.sha256(lock.read_bytes()).hexdigest()
            have = marker.read_text(encoding="utf-8").strip().lower()
            return have[:12] if have == want else "stale:" + have[:12]
        return "unmarked"  # node_modules present but installed outside setup: accepted
    if kind == "ftgs-venv":  # opt-in, several GB: detected from the marker the installer wrote (blenderbench.ftgs_tool)
        from blenderbench import ftgs_tool
        return ftgs_tool.installed_version(root)
    if kind == "npm-package":
        pj = root / d["dir"] / "node_modules" / d["package"] / "package.json"
        if not pj.is_file():
            return None
        return json.loads(pj.read_text(encoding="utf-8")).get("version")
    return None


def _ints(v: str) -> list[int]:
    return [int(x) for x in re.findall(r"\d+", v)]


def _status(spec: dict, installed: str | None) -> str:
    if installed is None:
        return "missing"
    if installed.startswith("stale:"):
        return "mismatch"
    pin, mode = spec["version"], spec["match"]
    if installed == "unmarked" or pin == "lockfile":
        return "ok"
    a, b = _ints(pin), _ints(installed)
    if mode == "major":  # a newer PATH node still works
        return "ok" if b and b[0] >= a[0] else "mismatch"
    n = 2 if mode == "minor" else max(len(a), len(b))
    return "ok" if a[:n] == b[:n] else "mismatch"


def gpu_info() -> list[dict]:
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total,driver_version",
             "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=15,
            creationflags=_flags()).stdout
        gpus = []
        for line in out.strip().splitlines():
            name, mem, drv = [p.strip() for p in line.split(",")]
            gpus.append({"name": name, "vram_gb": round(int(mem) / 1024, 1), "driver": drv})
        if gpus:
            return gpus
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    try:  # WMI fallback; AdapterRAM is 32-bit so VRAM can be under-reported.
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command",
             "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + '|' + $_.AdapterRAM }"],
            capture_output=True, text=True, timeout=20, creationflags=_flags()).stdout
        gpus = []
        for line in out.strip().splitlines():
            name, _, ram = line.partition("|")
            gpus.append({"name": name.strip(),
                         "vram_gb": round(int(ram) / 1024**3, 1) if ram.strip().isdigit() else None,
                         "driver": None})
        return gpus
    except (OSError, subprocess.SubprocessError):
        return []


def compute_tools(root: Path, blender_exe: Path | None) -> dict:
    manifest = load_manifest(root)
    tools: dict = {}
    for name, spec in manifest.items():
        installed = _detect(spec, root, blender_exe)
        status = _status(spec, installed)
        entry = {"pinned": spec["version"], "installed": installed, "status": status,
                 "optional": bool(spec.get("optional")), "ok": status == "ok"}
        if spec.get("on_demand"):  # installs itself when the first job that needs it runs (never by default)
            entry["on_demand"] = True
        if status != "ok":
            entry["why"] = spec["fix"]
        tools[name] = entry
    for name, spec in manifest.items():  # a tool is usable only when its prerequisites are
        for dep in spec.get("requires", []):
            dep_t = tools.get(dep)
            if tools[name]["ok"] and not (dep_t and dep_t["ok"]):
                why = dep_t.get("why", "unavailable") if dep_t else "not in runner-tools.json"
                tools[name].update(ok=False, why=f"needs {dep}: {why}")
    return tools


def tools_status(root: Path | None = None, refresh: bool = False) -> dict:
    """Cached tool detection, keyed on the repo root only. One lock so concurrent cold polls detect once."""
    root = root or repo_root()
    with _lock:
        age = time.time() - _cache["at"]
        cached = _cache["tools"]
        if not refresh and cached is not None and _cache["root"] == str(root):
            ttl = _TTL_OK if all(t["ok"] or t["optional"] for t in cached.values()) else _TTL_BAD
            if age < ttl:
                return cached
        tools = compute_tools(root, _blender_exe())
        _cache.update(at=time.time(), root=str(root), tools=tools)
        return tools


def _installs_itself(t: dict) -> bool:
    """An opt-in tool that is simply not there yet: the job that needs it installs it on its first run, so a missing
    one does not refuse the job (a mismatched version still does)."""
    return bool(t.get("on_demand")) and t["status"] == "missing"


def missing_for(names: Iterable[str], root: Path | None = None, refresh: bool = False) -> list[str]:
    """Messages naming each required tool that is not usable here, with the fix; [] when runnable."""
    tools = tools_status(root, refresh=refresh)
    out = []
    for n in names:
        t = tools.get(n)
        if t is None:
            out.append(f"{n} (not in runner-tools.json)")
        elif not t["ok"] and not _installs_itself(t):
            out.append(f"{n} ({t['status']}; fix: {t.get('why', 'reinstall')})")
    return out


def job_types_status(job_types: dict, tools: dict) -> dict:
    out = {}
    for name, jt in job_types.items():
        if jt.missing is not None:
            miss = jt.missing()
        else:
            miss = []
            for n in jt.requires:
                t = tools.get(n)
                if t is None:
                    miss.append(f"{n} (not in runner-tools.json)")
                elif not t["ok"] and not _installs_itself(t):
                    miss.append(f"{n} ({t['status']}; fix: {t.get('why', 'reinstall')})")
        out[name] = "ok" if not miss else "missing: " + "; ".join(miss)
    return out


def _gpu_cached() -> list[dict]:
    with _lock:
        if _gpu["value"] is None or time.time() - _gpu["at"] > _TTL_OK:
            _gpu.update(at=time.time(), value=gpu_info())
        return _gpu["value"]


def build(job_types: dict, root: Path | None = None) -> dict:
    """The health `capabilities` block. Detection errors degrade to {"error": ...}, never a 500."""
    try:
        tools = tools_status(root)
        return {"gpu": _gpu_cached(), "tools": tools,
                "job_types": job_types_status(job_types, tools)}
    except Exception as exc:
        return {"error": f"{type(exc).__name__}: {exc}"}


def warm(job_types: dict) -> None:
    """Startup precompute (run in a thread) so the first health poll is not cold."""
    build(job_types)
