"""User intent: web-optimized GLB companions (scene.web.glb, scene.preview.web.glb,
scene.proxy.glb) so the viewer can show a proxy fast and stream a compressed full scene.
Raw GLBs stay the source of truth; this only ever ADDS files next to them, idempotently.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

MANIFEST_NAME = "glb_optimize.json"
ARCHIVE_DIRNAME = "_archive"
TOOL_DIR = Path(__file__).resolve().parents[2] / "tools" / "glb-optimize"
# Single source of truth: the node tool's package.json (shipped with it to runners).
def _read_tool_version() -> str:
    # The optimizer is advisory: a missing/broken tool folder must never stop the
    # harness (protocol/rerender/material_preview import this module) from importing.
    try:
        return json.loads((TOOL_DIR / "package.json").read_text(encoding="utf-8"))["toolVersion"]
    except Exception:
        return "glb-optimize/unavailable"


TOOL_VERSION = _read_tool_version()

COMPANIONS = ("scene.web.glb", "scene.preview.web.glb", "scene.proxy.glb")
DEFAULT_BUDGET_S = 600  # overall wall-clock cap for one run's three node jobs
RUNNER_NODE = Path(__file__).resolve().parents[2] / ".runner" / "tools" / "node" / "node.exe"

# (source file, kind, output file). The proxy is always of the raw scene.glb, see _jobs().
_WEB_JOBS = (
    ("scene.glb", "web", "scene.web.glb"),
    ("scene.preview.glb", "web", "scene.preview.web.glb"),
)


@dataclass
class OptimizeResult:
    run_id: str
    status: str  # "optimized" | "skipped" | "no-glb" | "failed"
    outputs: dict[str, int] = field(default_factory=dict)
    error: str | None = None


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def discover_runs(runs_root: Path) -> list[Path]:
    """Every run dir (active and archived) holding at least one source GLB."""
    found: list[Path] = []
    for root in (runs_root, runs_root / ARCHIVE_DIRNAME):
        if not root.is_dir():
            continue
        for path in sorted(root.iterdir()):
            if path.name == ARCHIVE_DIRNAME or not path.is_dir():
                continue
            if (path / "scene.glb").is_file() or (path / "scene.preview.glb").is_file():
                found.append(path)
    return found


def invalidate_companions(run: Path) -> None:
    """Delete every companion and the manifest. Called wherever a raw GLB is replaced
    (rerender, material-preview) so a stale companion is never served; the next
    runner-side optimize rebuilds them. Cheap: no optimizer call here."""
    for name in (*COMPANIONS, MANIFEST_NAME, MANIFEST_NAME + ".tmp"):
        try:
            (run / name).unlink(missing_ok=True)
        except OSError:
            pass


def find_node() -> str | None:
    """The runner's portable Node when installed, else whatever is on PATH."""
    if RUNNER_NODE.is_file():
        return str(RUNNER_NODE)
    return shutil.which("node")


def valid_companions(run: Path) -> list[str]:
    """Companions safe to publish: listed in a manifest of the current tool version with
    no error, and whose recorded source size and output size still match the files."""
    manifest = _read_manifest(run)
    if not manifest or manifest.get("tool") != TOOL_VERSION or manifest.get("error"):
        return []
    good = []
    for name, entry in (manifest.get("outputs") or {}).items():
        if name not in COMPANIONS or not isinstance(entry, dict):
            continue
        src, out = run / str(entry.get("source", "")), run / name
        if (src.is_file() and out.is_file()
                and src.stat().st_size == entry.get("source_bytes")
                and out.stat().st_size == entry.get("bytes")):
            good.append(name)
    return good


def _error_summary(text: str) -> str:
    """First meaningful line of node's output: prefer an `Error` line, never the
    trailing "Node.js vXX" banner."""
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    for ln in lines:
        if "Error" in ln and not ln.startswith("at "):
            return ln[:300]
    for ln in lines:
        if not ln.startswith(("Node.js v", "at ", "^", "throw ")):
            return ln[:300]
    return "node failed with no output"


def _stats_from_stdout(stdout: str) -> dict:
    try:
        last = (stdout or "").strip().splitlines()[-1]
        data = json.loads(last)
        return data if isinstance(data, dict) else {}
    except (IndexError, ValueError):
        return {}


def _jobs(run: Path) -> list[tuple[str, str, str]]:
    jobs = [j for j in _WEB_JOBS if (run / j[0]).is_file()]
    # The proxy is of the RAW export (the viewer's default); a hand-made legacy bake only gets its web companion.
    if (run / "scene.glb").is_file():
        jobs.append(("scene.glb", "proxy", "scene.proxy.glb"))
    return jobs


def _read_manifest(run: Path) -> dict | None:
    try:
        data = json.loads((run / MANIFEST_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def is_up_to_date(run: Path, jobs, shas: dict[str, str]) -> bool:
    manifest = _read_manifest(run)
    if not manifest or manifest.get("tool") != TOOL_VERSION:
        return False
    outs = manifest.get("outputs", {})
    for src, _kind, out in jobs:
        entry = outs.get(out)
        out_path = run / out
        if not entry or entry.get("source") != src or entry.get("source_sha256") != shas[src]:
            return False
        if not out_path.is_file() or out_path.stat().st_size != entry.get("bytes"):
            return False
    return True


def _record_failure(run: Path, error: str) -> OptimizeResult:
    """Leave a failure note in the manifest (never an up-to-date one, so a later
    run retries) and return the failed result. Best effort: the note is advisory."""
    try:
        (run / MANIFEST_NAME).write_text(
            json.dumps({"tool": TOOL_VERSION, "error": error, "outputs": {}}, indent=2),
            encoding="utf-8")
    except OSError:
        pass
    return OptimizeResult(run.name, "failed", error=error)


def optimize_run_safe(run: Path, **kwargs) -> OptimizeResult:
    """optimize_run that can never raise: a pipeline hook must not fail an eval run."""
    try:
        return optimize_run(run, **kwargs)
    except Exception as exc:  # noqa: BLE001 - advisory step, record and move on
        return _record_failure(run, f"{type(exc).__name__}: {exc}")


def optimize_run(run: Path, *, force: bool = False, node_exe: str | None = None,
                 tool_dir: Path = TOOL_DIR, runner=subprocess.run,
                 timeout_s: float = 1800, budget_s: float = DEFAULT_BUDGET_S) -> OptimizeResult:
    # Interrupted runs can leave multi-hundred-MB *.glb.tmp that would ride run sync.
    for stale in run.glob("*.glb.tmp"):
        stale.unlink(missing_ok=True)
    jobs = _jobs(run)
    if not jobs:
        return OptimizeResult(run.name, "no-glb")
    shas = {src: sha256_file(run / src) for src in {j[0] for j in jobs}}
    if not force and is_up_to_date(run, jobs, shas):
        return OptimizeResult(run.name, "skipped")

    node = node_exe or find_node()
    if not node:
        return _record_failure(run, "node not found on PATH")
    if not (tool_dir / "node_modules").is_dir():
        return _record_failure(run, f"run `npm ci` in {tool_dir} first")

    # Rebuilding: drop every old companion first (incl. orphans whose source is gone) so a
    # failure or timeout can never leave a stale or partial file behind.
    invalidate_companions(run)
    deadline = time.monotonic() + budget_s
    outputs: dict[str, dict] = {}
    for src, kind, out in jobs:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            invalidate_companions(run)
            return _record_failure(run, f"{out}: overall {budget_s:.0f}s budget exhausted")
        cmd = [node, "--max-old-space-size=16384", str(tool_dir / "optimize.mjs"),
               "--in", str(run / src), "--out", str(run / out), "--kind", kind]
        try:
            proc = runner(cmd, capture_output=True, text=True, timeout=min(timeout_s, remaining),
                          encoding="utf-8", errors="replace")
        except subprocess.TimeoutExpired:
            invalidate_companions(run)
            return _record_failure(run, f"{out}: timed out")
        if proc.returncode != 0:
            invalidate_companions(run)
            return _record_failure(
                run, f"{out}: {_error_summary(proc.stderr or proc.stdout)}")
        outputs[out] = {
            "source": src, "source_sha256": shas[src],
            "source_bytes": (run / src).stat().st_size,
            "bytes": (run / out).stat().st_size, "kind": kind,
        }
        stats = _stats_from_stdout(proc.stdout)
        if stats.get("overBudget"):
            outputs[out]["over_budget"] = True  # proxy still exceeds its 1 MB target
    manifest = {"tool": TOOL_VERSION, "outputs": outputs}
    tmp = run / (MANIFEST_NAME + ".tmp")
    tmp.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    os.replace(tmp, run / MANIFEST_NAME)
    return OptimizeResult(run.name, "optimized", {k: v["bytes"] for k, v in outputs.items()})


if __name__ == "__main__":
    # `python -m blenderbench.glb_optimize <runs_root>`: print "<run_id>/<file>" for every
    # publishable companion (used by deploy/publish-runs.sh; stat-only, never optimizes).
    # `... <runs_root> --no-glb-tasks <tasks_root>`: print the id of every run whose task asks for no GLB
    # (outputs.outputs_for: scene tasks), so the publish note does not count runs that never get companions.
    if len(sys.argv) >= 4 and sys.argv[2] == "--no-glb-tasks":
        from .outputs import outputs_for_run
        for run in discover_runs(Path(sys.argv[1])):
            outs = outputs_for_run(run, Path(sys.argv[3]))
            if outs is not None and not outs.glb:
                print(run.name)
    else:
        for run in discover_runs(Path(sys.argv[1])):
            for name in valid_companions(run):
                print(f"{run.name}/{name}")
