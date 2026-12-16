"""Re-capture an already-saved scene.blend in headless Blender.

The blend file is loaded by Blender before this script runs. This script never
saves it; capture artifacts are written to a staging run directory supplied by
the harness.
"""
import json
import sys
from pathlib import Path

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


def main():
    out_dir = Path(_arg("--out", "."))
    sweep_params = json.loads(_arg("--sweep-params", "[]"))
    params = {
        "renders_dir": str(out_dir / "renders").replace("\\", "/"),
        "glb_path": str(out_dir / "scene.glb").replace("\\", "/"),
        "engine": _arg("--engine", "CYCLES"),
        "resolution": int(_arg("--resolution", "1536")),
        "samples": int(_arg("--samples", "64")),
        "device": _arg("--device", "GPU"),
        "compute_backend": _arg("--compute-backend", "AUTO"),
        "turntable_frames": int(_arg("--turntable-frames", "4")),
        "video_mode": _arg("--video-mode", "0") == "1",
        "anim_frames": int(_arg("--anim-frames", "0")),
        "anim_fps": int(_arg("--anim-fps", "0")),
        "video_width": int(_arg("--video-width", "1024")),
        "video_height": int(_arg("--video-height", "576")),
        "video_samples": int(_arg("--video-samples", "32")),
        "geonodes_mode": _arg("--geonodes-mode", "0") == "1",
        "sweep_params": sweep_params,
        "sweep_frames": int(_arg("--sweep-frames", "0")),
        "export_collection": _arg("--export-collection", "") or None,
        "export_glb": "--no-glb" not in sys.argv,
    }
    header = "CAPTURE_PARAMS = " + repr(params) + "\n\n"
    source = bundle_capture_source(header)
    exec(compile(source, str(CAPTURE_BPY), "exec"), {})


main()
