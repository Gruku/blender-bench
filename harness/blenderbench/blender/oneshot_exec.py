"""Runs INSIDE headless Blender (blender -b --factory-startup --python this).
Clears the scene, exec()s the model's one-shot script, saves scene.blend, then
runs capture_bpy.py. Writes oneshot_result.json for the harness to read.

Usage:
  blender -b --factory-startup --python oneshot_exec.py -- \
    --script <script.py> --out <run_dir> --engine BLENDER_EEVEE \
    --resolution 1024 --samples 64 --turntable-frames 4 [--export-collection export] [--no-glb]
"""
import json
import os
import sys
import traceback
from pathlib import Path

import bpy

# Inside Blender the harness package is not importable; its pure-stdlib bundler
# sits next to this script.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from capture_source import CAPTURE_BPY, bundle_capture_source  # noqa: E402


def _arg(name, default):
    argv = sys.argv
    if "--" not in argv:
        return default
    tail = argv[argv.index("--") + 1:]
    return tail[tail.index(name) + 1] if name in tail else default


def _run_capture(out_dir, engine, resolution, samples, device,
                 compute_backend, frames, export_collection=None, export_glb=True):
    renders_dir = str(Path(out_dir) / "renders").replace("\\", "/")
    glb_path = str(Path(out_dir) / "scene.glb").replace("\\", "/")
    header = (
        "CAPTURE_PARAMS = {\n"
        f"    'renders_dir': {renders_dir!r},\n"
        f"    'glb_path': {glb_path!r},\n"
        f"    'resolution': {resolution},\n"
        f"    'samples': {samples},\n"
        f"    'engine': {engine!r},\n"
        f"    'turntable_frames': {frames},\n"
        f"    'device': {device!r},\n"
        f"    'compute_backend': {compute_backend!r},\n"
        f"    'export_collection': {export_collection!r},\n"
        f"    'export_glb': {export_glb!r},\n"
        "}\n\n"
    )
    source = bundle_capture_source(header)
    exec(compile(source, str(CAPTURE_BPY), "exec"), {})


def main():
    script_path = _arg("--script", "")
    out_dir = _arg("--out", ".")
    engine = _arg("--engine", "CYCLES")
    resolution = int(_arg("--resolution", "1536"))
    device = _arg("--device", "GPU")
    compute_backend = _arg("--compute-backend", "AUTO")
    samples = int(_arg("--samples", "64"))
    frames = int(_arg("--turntable-frames", "4"))
    export_collection = _arg("--export-collection", "") or None
    export_glb = "--no-glb" not in sys.argv

    result = {"script_error": None, "blend_saved": False}

    # Clear factory scene to empty (default cube/light/camera) so the model
    # builds everything and any camera at capture time is the model's own.
    try:
        for obj in list(bpy.data.objects):
            bpy.data.objects.remove(obj, do_unlink=True)
    except Exception:
        pass

    # Exec the model's script. An uncaught exception is recorded; the partial
    # scene still competes (robust code is part of what one-shot measures).
    # Catch SystemExit too: a model script that calls sys.exit() would otherwise
    # escape here, leave no marker, and be misattributed as env_error — a free
    # pass instead of a scored failure.
    try:
        script_text = Path(script_path).read_text(encoding="utf-8")
        exec(compile(script_text, script_path, "exec"), {"__name__": "__main__"})
    except (Exception, SystemExit):
        result["script_error"] = traceback.format_exc()

    # Save the model's scene BEFORE capture adds temp cameras/lights.
    blend_path = str(Path(out_dir) / "scene.blend").replace("\\", "/")
    try:
        bpy.ops.wm.save_as_mainfile(filepath=blend_path)
        result["blend_saved"] = os.path.exists(blend_path)
    except Exception:
        result["blend_saved"] = False

    # Capture writes its own capture_result.json; if it throws before that,
    # the harness's collect_result reports the missing sidecar.
    try:
        _run_capture(out_dir, engine, resolution, samples, device,
                     compute_backend, frames, export_collection, export_glb)
    except Exception as exc:
        print("[oneshot] capture failed: %s" % exc, flush=True)

    with open(os.path.join(out_dir, "oneshot_result.json"), "w") as fh:
        json.dump(result, fh)
    print("[oneshot] done script_error=%s blend_saved=%s"
          % (result["script_error"] is not None, result["blend_saved"]), flush=True)


main()
