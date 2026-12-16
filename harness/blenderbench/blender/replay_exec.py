# User intent: rebuild a crashed run's scene by re-running the model's recorded execute_blender_code scripts headless, so a Blender crash doesn't throw away the model's work.
"""Replay recorded execute_blender_code scripts onto the loaded blend.

Run as `blender -b --factory-startup [start.blend] --python replay_exec.py --
--calls calls.json --out scene.blend --report report.json`.

Each script runs in a fresh `{"result": {}}` namespace like the MCP addon;
exceptions are recorded, never fatal, because the model kept going after its
own errors. Renders, saves, quit and viewport-navigation operators are
skipped: they cost minutes, write to paths the model chose, end the replay, or
(view ops run from a script) segfault Blender — none of them change the scene.
Before each call its id is written to --progress, so when a call still crashes
Blender the harness can exclude it (--skip-ids) and replay again.
"""
import json
import re
import sys
import traceback

import bpy

_SKIPPED_OPS = re.compile(
    r"\bbpy\.ops\.(?:render\.render|render\.opengl|wm\.save_as_mainfile"
    r"|wm\.save_mainfile|wm\.quit_blender|wm\.redraw_timer"
    r"|image\.view_\w+|view3d\.view_\w+|view3d\.zoom\w*|view2d\.\w+"
    r"|screen\.(?:screenshot\w*|area_\w+|region_\w+|screen_full_area))\s*\(")


def _arg(name, default=None):
    tail = sys.argv[sys.argv.index("--") + 1:]
    return tail[tail.index(name) + 1] if name in tail else default


def _skip(*_args, **_kwargs):
    return {"FINISHED"}


def main():
    calls = json.loads(open(_arg("--calls"), encoding="utf-8").read())
    skip_ids = set(json.loads(_arg("--skip-ids", "[]")))
    progress = _arg("--progress")
    results = []
    for call in calls:
        if call.get("id") in skip_ids:
            results.append({"id": call.get("id"), "status": "skipped",
                            "error": "crashed Blender during an earlier replay"})
            continue
        if progress:
            with open(progress, "w", encoding="utf-8") as fh:
                fh.write(str(call.get("id")))
        code = _SKIPPED_OPS.sub("__bb_skip(", call["code"])
        try:
            exec(compile(code, "<replay %s>" % call.get("id"), "exec"),
                 {"result": {}, "__bb_skip": _skip})
            results.append({"id": call.get("id"), "status": "ok"})
        except BaseException as exc:  # SystemExit from a model script too
            results.append({"id": call.get("id"), "status": "error",
                            "error": "".join(traceback.format_exception_only(
                                type(exc), exc)).strip()[:500]})
    bpy.ops.wm.save_as_mainfile(filepath=_arg("--out"))
    with open(_arg("--report"), "w", encoding="utf-8") as fh:
        json.dump({"results": results,
                   "objects": len(bpy.data.objects),
                   "blender_version": bpy.app.version_string}, fh)


main()
