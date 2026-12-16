"""User intent: give every existing run a renders/camera.json (the exact hero
camera) so the web 3D viewer can open at the hero framing. Headless Blender only;
adds one file per run and never touches anything else. Camera maths is the single
shared implementation in blender/camera_sidecar.py (also used by capture).
"""

from __future__ import annotations

import json
import os
import struct
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

EXEC_SCRIPT = Path(__file__).with_name("blender") / "camera_sidecar_exec.py"


@dataclass(frozen=True)
class SidecarResult:
    run_id: str
    status: str  # written | skipped | failed
    source: str | None = None
    detail: str | None = None


def _png_size(path: Path) -> tuple[int, int]:
    with open(path, "rb") as fh:
        head = fh.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("hero.png is not a PNG")
    return struct.unpack(">II", head[16:24])


def camera_source(run_path: Path) -> str:
    """'model' | 'fallback' as recorded by capture; raises if unknown."""
    data = json.loads((run_path / "renders" / "capture_result.json")
                      .read_text(encoding="utf-8"))
    src = data.get("camera")
    if src not in ("model", "fallback"):
        raise ValueError("capture_result.json has no camera source")
    return src


def hero_frame(run_path: Path) -> int | None:
    """Frame capture held the scene on before the hero (final anim frame), else None."""
    try:
        data = json.loads((run_path / "renders" / "capture_result.json")
                          .read_text(encoding="utf-8"))
        n = int(data.get("anim_frames_expected") or 0)
    except Exception:
        return None
    return n if n > 0 else None


def backfill_run(run_path: Path, blender_exe: Path, *, force: bool = False,
                 check_render: Path | None = None,
                 timeout_s: float = 900) -> SidecarResult:
    run_path = Path(run_path).resolve()
    rid = run_path.name
    target = run_path / "renders" / "camera.json"
    hero = run_path / "renders" / "hero.png"
    blend = run_path / "scene.blend"
    if target.exists() and not force:
        return SidecarResult(rid, "skipped", detail="camera.json exists")
    if not hero.is_file():
        return SidecarResult(rid, "skipped", detail="no hero.png")
    if not blend.is_file():
        return SidecarResult(rid, "failed", detail="scene.blend missing")
    try:
        source = camera_source(run_path)
        w, h = _png_size(hero)
    except Exception as exc:
        return SidecarResult(rid, "failed", detail=str(exc))

    tmp = target.with_name("camera.json.tmp")
    tmp.unlink(missing_ok=True)
    cmd = [str(blender_exe), "--factory-startup", "--background", str(blend),
           "--python", str(EXEC_SCRIPT), "--", "--out", str(tmp),
           "--source", source, "--size", f"{w}x{h}"]
    frame = hero_frame(run_path)
    if frame:
        cmd += ["--frame", str(frame)]
    if check_render:
        cmd += ["--check-render", str(check_render)]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True,
                              timeout=timeout_s, check=False)
    except subprocess.TimeoutExpired:
        tmp.unlink(missing_ok=True)
        return SidecarResult(rid, "failed", source, "blender timed out")
    if proc.returncode != 0 or not tmp.is_file():
        tmp.unlink(missing_ok=True)
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-1:]
        return SidecarResult(rid, "failed", source,
                             "blender exit %s %s" % (proc.returncode, tail))
    os.replace(tmp, target)
    return SidecarResult(rid, "written", source)


def backfill_all(runs_root: Path, blender_exe: Path, *, run: str | None = None,
                 force: bool = False, jobs: int = 2) -> list[SidecarResult]:
    runs_root = Path(runs_root)
    if run:
        paths = [runs_root / run]
    else:
        paths = sorted(p for p in runs_root.iterdir()
                       if p.is_dir() and not p.name.startswith(("_", ".")))
    with ThreadPoolExecutor(max_workers=max(1, jobs)) as pool:
        return list(pool.map(
            lambda p: backfill_run(p, blender_exe, force=force), paths))
