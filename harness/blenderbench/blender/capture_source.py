"""User intent: one place that assembles the capture script Blender execs, so the agentic
(MCP), one-shot and rerender captures all run the same bundle and cannot drift apart.

Pure stdlib: the harness imports it as blenderbench.blender.capture_source, and
oneshot_exec.py / rerender_exec.py (running inside Blender, without the harness
package) import it as a sibling module.
"""
from pathlib import Path

_HERE = Path(__file__).resolve().parent
CAPTURE_BPY = _HERE / "capture_bpy.py"
# Pure-bpy helpers capture_bpy calls by bare name (it may not import from
# blenderbench), defined ahead of it in the same exec namespace.
BUNDLED_MODULES = (_HERE / "lighting.py", _HERE / "camera_sidecar.py",
                   _HERE / "glb_export.py", _HERE / "motion_probe.py")


def bundle_capture_source(header: str) -> str:
    """`header` (the CAPTURE_PARAMS assignment) + the bundled helpers + capture_bpy."""
    helpers = "\n\n".join(p.read_text(encoding="utf-8") for p in BUNDLED_MODULES)
    return header + helpers + "\n\n" + CAPTURE_BPY.read_text(encoding="utf-8")
