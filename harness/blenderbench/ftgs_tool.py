"""User intent: the opt-in "ftgs" runner tool (CUDA PyTorch + openftgs + gsplat in its own venv, plus the CUDA toolkit and
the MSVC build tools gsplat compiles with) is several GB, so it is never installed by default: this module detects
it, builds the compiler environment its jobs run in, and installs the venv on demand when the first job that needs it
runs. The CUDA toolkit and the MSVC build tools are system software that needs an administrator, and the runner starts
unelevated, so they are a separate one-time script a person runs on the runner (install-ftgs-prereqs.ps1); a job that
finds them missing stops at once and says so instead of waiting on a prompt nobody can answer.
Detection lives here once; the console's capability report reads it from here.
"""
from __future__ import annotations

import functools
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path

from . import splat
from .splat import REPO_ROOT, StageError, _read_json, _write_json

TOOL = "ftgs"
MARKER_NAME = ".bench-ftgs.json"
# gsplat builds against the CUDA that PyTorch was built with (torch refuses a different major); the pin is 12.8.x.
CUDA_MIN = (12, 8)
CUDA_MAX_MAJOR = 12
VSWHERE_COMPONENT = "Microsoft.VisualStudio.Component.VC.Tools.x86.x64"
INSTALL_TIMEOUT_S = 3 * 3600
PREREQS_SCRIPT = "install-ftgs-prereqs.ps1"
FAILURE_NAME = "install-failure.json"   # written by install-ftgs.ps1 when it stops; the marker is written only on success
EXT_DIR_MAX = 120   # a torch-extensions dir path longer than this (or with a space in it) is moved to <drive>:\bench-ftgs-ext


class PrereqsMissing(Exception):
    """The CUDA toolkit / MSVC build tools are not on this runner and only an administrator can install them."""

    def __init__(self, message: str, status: dict):
        super().__init__(message)
        self.status = status


class BuildFailed(Exception):
    """The install finished but gsplat's CUDA code does not compile here: the answer to the probe's question, with the
    compiler output."""

    def __init__(self, error: str):
        super().__init__(error)
        self.error = error


def tool_dir(root: Path | None = None) -> Path:
    return (root or REPO_ROOT) / ".runner" / "tools" / TOOL


def marker_path(root: Path | None = None) -> Path:
    return tool_dir(root) / MARKER_NAME


def venv_python(root: Path | None = None) -> Path:
    sub = ("Scripts", "python.exe") if sys.platform == "win32" else ("bin", "python")
    return tool_dir(root) / "venv" / sub[0] / sub[1]


def failure_path(root: Path | None = None) -> Path:
    return tool_dir(root) / FAILURE_NAME


def read_failure(root: Path | None = None) -> dict | None:
    """Why the last install stopped (install-failure.json), or None."""
    return _read_json(failure_path(root))


def installed_info(root: Path | None = None) -> dict | None:
    """The install marker while the venv's python is there; None = not installed. The installer writes the marker only
    after a gsplat import and CUDA compile check passed, so a half-finished install has no marker and the next job
    runs the (idempotent) installer again."""
    info = _read_json(marker_path(root))
    if not info or not venv_python(root).is_file() or info.get("compile_ok") is False:
        return None
    return info


def installed_version(root: Path | None = None) -> str | None:
    info = installed_info(root)
    version = info.get("openftgs") if info else None
    return str(version) if version else None


def installer_script(root: Path | None = None) -> Path | None:
    """install-ftgs.ps1 in a repo checkout (scripts/) or at the root of a runner package."""
    base = root or REPO_ROOT
    for rel in ("scripts/install-ftgs.ps1", "install-ftgs.ps1"):
        if (base / rel).is_file():
            return base / rel
    return None


# --- the build environment (MSVC + CUDA) -----------------------------------------------------------------------

def _version_tuple(name: str) -> tuple[int, ...]:
    return tuple(int(x) for x in re.findall(r"\d+", name))


def nvcc_version(home: Path) -> tuple[int, int] | None:
    """(major, minor) that `nvcc --version` reports for a toolkit, None when it cannot be run or says nothing."""
    exe = home / "bin" / ("nvcc.exe" if sys.platform == "win32" else "nvcc")
    try:
        out = subprocess.run([str(exe), "--version"], capture_output=True, text=True, timeout=30,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(r"release (\d+)\.(\d+)", out or "")
    return (int(m.group(1)), int(m.group(2))) if m else None


def cuda_toolkit_ok(home: Path) -> bool:
    """A toolkit whose nvcc really runs and is 12.8 or newer 12.x (a folder name and an nvcc.exe prove neither: an
    interrupted toolkit install leaves both)."""
    v = nvcc_version(home)
    return v is not None and v[0] == CUDA_MAX_MAJOR and v >= CUDA_MIN


def find_cuda_home(env: dict | None = None, verify=None) -> Path | None:
    """The CUDA 12.8+ toolkit root: CUDA_HOME / CUDA_PATH when it holds nvcc, else the newest v12.x under Program
    Files (a runner that was running while the toolkit was installed does not have the new variables yet). With
    `verify` (cuda_toolkit_ok) each candidate must also pass it."""
    env = os.environ if env is None else env
    exe = "nvcc.exe" if sys.platform == "win32" else "nvcc"
    ok = verify or (lambda p: True)
    for key in ("CUDA_HOME", "CUDA_PATH"):
        if env.get(key) and (Path(env[key]) / "bin" / exe).is_file() and ok(Path(env[key])):
            return Path(env[key])
    base = Path(env.get("ProgramFiles", "C:/Program Files")) / "NVIDIA GPU Computing Toolkit" / "CUDA"
    if not base.is_dir():
        return None
    found = [(p, _version_tuple(p.name)) for p in base.glob("v*") if (p / "bin" / exe).is_file()]
    found = [(p, v) for p, v in found if v[:1] == (CUDA_MAX_MAJOR,) and v[:2] >= CUDA_MIN and ok(p)]
    return max(found, key=lambda pv: pv[1])[0] if found else None


def find_vcvars(env: dict | None = None) -> Path | None:
    """vcvars64.bat of a Visual Studio / Build Tools install that has the C++ x64 tools (via vswhere)."""
    env = os.environ if env is None else env
    vswhere = Path(env.get("ProgramFiles(x86)", "C:/Program Files (x86)")) / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"
    if not vswhere.is_file():
        return None
    try:
        out = subprocess.run([str(vswhere), "-latest", "-products", "*", "-requires", VSWHERE_COMPONENT,
                              "-property", "installationPath"], capture_output=True, text=True, timeout=30,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    root = out.strip().splitlines()[0].strip() if out.strip() else ""
    bat = Path(root) / "VC" / "Auxiliary" / "Build" / "vcvars64.bat" if root else None
    return bat if bat and bat.is_file() else None


def parse_env_dump(text: str) -> dict[str, str]:
    """The output of cmd's "set": NAME=value per line (names with no "=" and the "=C:" drive entries are skipped)."""
    out = {}
    for line in text.splitlines():
        name, eq, value = line.partition("=")
        if eq and name and not name.startswith("="):
            out[name] = value.rstrip("\r")
    return out


def _vcvars_env(vcvars: Path) -> dict[str, str]:
    cmdline = 'cmd.exe /d /s /c ""%s" >nul 2>&1 && set"' % vcvars
    out = subprocess.run(cmdline, capture_output=True, text=True, timeout=120,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    return parse_env_dump(out)


def ext_dir(root: Path | None = None) -> Path:
    """Where torch builds gsplat's extension. ninja and nvcc paths overrun MAX_PATH, and a space in them breaks
    cpp_extension builds, so a tool dir that is long or has a space (a runner unpacked under "Telegram Desktop") gets
    <drive>:\\bench-ftgs-ext instead. install-ftgs.ps1 applies the same rule and records the choice in the marker."""
    chosen = (installed_info(root) or {}).get("ext_dir")
    if chosen:
        return Path(chosen)
    plain = tool_dir(root) / "ext"
    text = str(plain)
    if sys.platform == "win32" and (" " in text or len(text) > EXT_DIR_MAX) and plain.drive:
        return Path(plain.drive + "\\") / "bench-ftgs-ext"
    return plain


def build_env(root: Path | None = None, base: dict | None = None) -> tuple[dict[str, str], list[str]]:
    """The environment ftgs and gsplat run in: the runner's own (minus provider keys), MSVC's compiler variables
    (vcvars64.bat), CUDA_HOME with nvcc on PATH, and a short TORCH_EXTENSIONS_DIR (ninja paths overrun MAX_PATH
    otherwise). Returns (env, notes); a note names each piece that could not be found, so a failed build is
    explained by what was missing."""
    from .blender.launcher import blender_env
    notes: list[str] = []
    env = dict(blender_env(base))
    if sys.platform == "win32":
        vcvars = find_vcvars(env)
        if vcvars is None:
            notes.append("MSVC build tools not found (vswhere sees no Visual Studio with the C++ x64 tools)")
        else:
            try:
                env.update(_vcvars_env(vcvars))
            except (OSError, subprocess.SubprocessError) as exc:
                notes.append(f"vcvars64.bat could not be run: {exc}")
        env["DISTUTILS_USE_SDK"] = "1"
        env["MSSdk"] = "1"
    cuda = find_cuda_home(env)
    if cuda is None:
        notes.append("CUDA toolkit 12.8+ (nvcc) not found")
    else:
        env["CUDA_HOME"] = env["CUDA_PATH"] = str(cuda)
        env["PATH"] = str(cuda / "bin") + os.pathsep + env.get("PATH", "")
    env["TORCH_EXTENSIONS_DIR"] = str(ext_dir(root))
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    return env, notes


@functools.lru_cache(maxsize=1)
def _env_check():
    """tools/splat-spike/ftgs_env_check.py as a module: it runs inside the ftgs venv (stdlib only) and owns the build-log
    summary, which the installer and the probe use too."""
    spec = importlib.util.spec_from_file_location("ftgs_env_check", splat.SPIKE_DIR / "ftgs_env_check.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def extract_build_error(text: str, limit: int = 60) -> str:
    """The part of a long gsplat build log that explains it: the first real compiler/linker error (never one of the
    hundreds of glm/nvcc warnings) with the lines after it, then the log's last `limit` lines."""
    return _env_check().summarize_build_log(text, tail=limit)


# --- the administrator-only prerequisites ----------------------------------------------------------------------------

def prereqs_script(root: Path | None = None) -> Path | None:
    """install-ftgs-prereqs.ps1 in a repo checkout (scripts/) or at the root of a runner package."""
    base = root or REPO_ROOT
    for rel in ("scripts/" + PREREQS_SCRIPT, PREREQS_SCRIPT):
        if (base / rel).is_file():
            return base / rel
    return None


def prereq_command(root: Path | None = None) -> str:
    script = prereqs_script(root)
    return 'powershell -NoProfile -ExecutionPolicy Bypass -File "%s"' % (script or PREREQS_SCRIPT)


def prereq_status(root: Path | None = None, env: dict | None = None, verify=cuda_toolkit_ok) -> dict:
    """Are the CUDA toolkit (nvcc --version 12.8+) and the MSVC C++ build tools on this runner? {ok, cuda, vcvars,
    missing: [names], command: the one-time elevated command}. They are system software: only an administrator
    installs them, and the unelevated runner never tries."""
    cuda = find_cuda_home(env, verify=verify)
    vcvars = find_vcvars(env)
    missing = []
    if cuda is None:
        missing.append("CUDA toolkit 12.8 or newer (nvcc)")
    if vcvars is None:
        missing.append("MSVC C++ build tools (Visual Studio Build Tools, VCTools workload)")
    return {"ok": not missing, "cuda": str(cuda) if cuda else None, "vcvars": str(vcvars) if vcvars else None,
            "missing": missing, "command": prereq_command(root)}


def prereq_message(status: dict) -> str:
    return ("The 4D trainer needs a one-time administrator install on this runner; missing: " + "; ".join(status["missing"]) +
            ". On the runner PC open PowerShell with 'Run as administrator' and run: " + status["command"] +
            "  Then queue the probe again. The runner never starts elevated installs itself (nobody is there to answer the prompt).")


# --- on-demand install of the venv (unelevated) ---------------------------------------------------------------------

def ensure_installed(progress, log_path: Path, root: Path | None = None, timeout_s: float = INSTALL_TIMEOUT_S,
                     run=None, reinstall: bool = False, prereq=None) -> dict:
    """Install the ftgs venv when it is not there (a uv venv with CUDA PyTorch + openftgs + gsplat, then a gsplat CUDA
    compile check) and return the install marker. Needs no administrator: the CUDA toolkit and the MSVC build tools
    must already be installed (install-ftgs-prereqs.ps1, once, elevated); when they are not, PrereqsMissing is raised
    at once. A compile failure raises BuildFailed (the probe's answer). `reinstall` rebuilds the venv from scratch."""
    info = installed_info(root)
    if info and not reinstall:
        return info
    if sys.platform != "win32":
        raise StageError("install", "install: the ftgs tool installer is Windows-only (MSVC, CUDA)")
    script = installer_script(root)
    if script is None:
        raise StageError("install", "install: install-ftgs.ps1 is not in this runner package; publish the runner and retry")
    status = (prereq or prereq_status)(root)
    if not status["ok"]:
        raise PrereqsMissing(prereq_message(status), status)
    base = root or REPO_ROOT
    progress("ftgs is not installed on this runner: installing CUDA PyTorch + openftgs + gsplat and compiling gsplat "
             "(a few GB, 15-45 min); log: " + str(log_path))
    argv = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(script),
            "-Root", str(base)]
    if reinstall:
        argv.append("-Reinstall")
        marker_path(root).unlink(missing_ok=True)
    failure_path(root).unlink(missing_ok=True)
    try:
        (run or splat._run)("install", argv, log_path, timeout_s)
    except StageError:
        failure = read_failure(root)
        if failure and failure.get("kind") == "gsplat-build":
            raise BuildFailed(str(failure.get("error") or "gsplat did not compile")) from None
        raise
    info = installed_info(root)
    if not info:
        raise StageError("install", f"install: install-ftgs.ps1 finished but wrote no {MARKER_NAME}; log: {log_path}")
    return info


def write_marker(root: Path | None, info: dict) -> None:
    """For tests and the installer's python side; the installer script writes the same JSON."""
    _write_json(marker_path(root), {"schema": 1, "compile_ok": True, **info})


def marker_json(root: Path | None = None) -> str:
    return json.dumps(installed_info(root) or {})
