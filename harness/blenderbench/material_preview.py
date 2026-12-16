"""Generate a presentation GLB without mutating the evaluator's raw scene.glb."""

from __future__ import annotations

import json
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .glb_optimize import invalidate_companions


BLENDER_SCRIPT = Path(__file__).with_name("blender") / "material_preview_bpy.py"


@dataclass(frozen=True)
class MaterialPreviewResult:
    ok: bool
    run_id: str
    output: Path | None = None
    report: Path | None = None
    error: str | None = None
    status: str = "failed"


_NOISE = ("DeprecationWarning", "WARNING:", "INFO", "Warning:")


def error_summary(text: str) -> str:
    """The most informative line of Blender output: a Traceback's final exception line, else an
    Error/Exception line, else the last [material-preview] status line, else the first non-noise
    line. Never a deprecation warning, the Blender banner, or a bare 'Traceback' header."""
    lines = [ln.rstrip() for ln in (text or "").splitlines() if ln.strip()]

    def bad(ln: str) -> bool:
        t = ln.strip()
        return (any(n in t for n in _NOISE) or t.startswith(("Blender ", "if ", "^", "at ", "File "))
                or t == "Blender quit")

    for i, ln in enumerate(lines):
        if ln.startswith("Traceback"):
            for tail in lines[i + 1:]:
                if not tail.startswith((" ", "	")) and not bad(tail):
                    return tail.strip()[:300]
    for ln in lines:
        if ("Error" in ln or "Exception" in ln) and not bad(ln):
            return ln.strip()[:300]
    status = [ln for ln in lines if ln.startswith("[material-preview]")]
    if status:
        return status[-1].strip()[:300]
    for ln in lines:
        if not bad(ln):
            return ln.strip()[:300]
    return "Blender failed with no usable output"


def _failure_summary(report_path: Path, stderr: str, stdout: str) -> str:
    """Prefer the bake script's own report (it names why the bake failed)."""
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
        parts = [str(e.get("error")) for e in report.get("errors") or [] if isinstance(e, dict)]
        parts += [f"{k.get('material')}: {k.get('reason')}" for k in report.get("skipped") or []
                  if isinstance(k, dict)]
        if parts:
            return f"preview bake {report.get('status', 'failed')}: " + "; ".join(parts)[:500]
    except (OSError, ValueError, AttributeError):
        pass
    combined = "\n".join(filter(None, [stdout, stderr]))
    return error_summary(stderr if "Traceback" in (stderr or "") else combined)


def run_export_collection(run_path: Path) -> str | None:
    """The collection the run's scene.glb was exported from (capture's glb_export record),
    so the preview GLB holds the same objects; None means the whole scene, as before."""
    sources = (
        lambda: json.loads((run_path / "renders" / "capture_result.json")
                           .read_text(encoding="utf-8")).get("glb_export"),
        lambda: json.loads((run_path / "metrics.json")
                           .read_text(encoding="utf-8"))["capture"].get("glb_export"),
    )
    for read in sources:
        try:
            record = read()
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
        if isinstance(record, dict):
            collection = record.get("collection")
            if record.get("fallback") or not isinstance(collection, str) or not collection:
                return None
            return collection
    return None


def generate_material_preview(
    run_path: Path,
    blender_exe: Path,
    *,
    resolution: int = 1024,
    timeout_s: float = 3600,
) -> MaterialPreviewResult:
    """Bake unsupported materials to a separate, atomically replaced GLB.

    Blender writes temporary siblings first. Existing ``scene.preview.glb`` and
    ``material-preview.json`` remain intact unless the process exits cleanly and
    its report declares success. ``scene.glb`` is never opened for writing.
    """

    run_path = run_path.resolve()
    run_id = run_path.name
    scene = run_path / "scene.blend"
    output = run_path / "scene.preview.glb"
    report = run_path / "material-preview.json"
    output_tmp = run_path / "scene.preview.tmp.glb"
    report_tmp = run_path / "material-preview.tmp.json"

    if not scene.is_file():
        return MaterialPreviewResult(False, run_id, error="scene.blend missing")
    if not blender_exe.is_file():
        return MaterialPreviewResult(False, run_id, error=f"Blender not found: {blender_exe}")
    if resolution < 64 or resolution > 4096:
        return MaterialPreviewResult(False, run_id, error="resolution must be between 64 and 4096")

    output_tmp.unlink(missing_ok=True)
    report_tmp.unlink(missing_ok=True)
    command = [
        str(blender_exe),
        "--factory-startup",
        "--background",
        str(scene),
        "--python",
        str(BLENDER_SCRIPT),
        "--",
        "--output",
        str(output_tmp),
        "--report",
        str(report_tmp),
        "--resolution",
        str(resolution),
    ]
    export_collection = run_export_collection(run_path)
    if export_collection:
        command += ["--export-collection", export_collection]

    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
    except subprocess.TimeoutExpired:
        output_tmp.unlink(missing_ok=True)
        report_tmp.unlink(missing_ok=True)
        return MaterialPreviewResult(False, run_id, error=f"Blender timed out after {timeout_s:g}s")
    except OSError as exc:
        output_tmp.unlink(missing_ok=True)
        report_tmp.unlink(missing_ok=True)
        return MaterialPreviewResult(False, run_id, error=f"Blender launch failed: {exc}")

    if completed.returncode != 0:
        detail = _failure_summary(report_tmp, completed.stderr, completed.stdout)
        output_tmp.unlink(missing_ok=True)
        report_tmp.unlink(missing_ok=True)
        return MaterialPreviewResult(False, run_id, error=detail)

    try:
        payload = json.loads(report_tmp.read_text(encoding="utf-8"))
        preview_status = payload.get("status")
        if preview_status == "not_needed":
            payload["output"] = None
            report_tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
            output_tmp.unlink(missing_ok=True)
            os.replace(report_tmp, report)
            return MaterialPreviewResult(
                True, run_id, report=report, status="not_needed")
        if preview_status != "ok":
            raise ValueError(f"bake report status is {preview_status!r}")
        if not output_tmp.is_file() or output_tmp.stat().st_size == 0:
            raise ValueError("Blender did not produce a preview GLB")
        payload["output"] = str(output)
        report_tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        os.replace(output_tmp, output)
        os.replace(report_tmp, report)
        invalidate_companions(run_path)  # preview GLB changed: its web/proxy companions are stale
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        output_tmp.unlink(missing_ok=True)
        report_tmp.unlink(missing_ok=True)
        return MaterialPreviewResult(False, run_id, error=f"Preview validation failed: {exc}")

    return MaterialPreviewResult(
        True, run_id, output=output, report=report, status="ok")
