# User intent: prove on a synthetic scene in real headless Blender (seconds, tiny renders) that a splat view set grows in
# place: render_views.py --extend keeps the finished views verbatim and in order, the coverage planner adds only new
# ones, and --reuse-from hard-links the finished images so only the new views render. Prints one line "RESULT {...}".
# Run: blender -b --factory-startup --python extend_checks.py
import json
import os
import runpy
import sys
import tempfile

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
RV = os.path.join(os.path.dirname(HERE), "render_views.py")
PLANNER = "coverage,hero=0.4,points=2000,shell_dirs=30,hero_nb=60,interior=40,detail=60"


def scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = bpy.context.scene
    for name, loc, size in (("Floor", (0, 0, -0.5), (12, 12, 1)), ("Cube", (0, 0, 0.5), (1, 1, 1)),
                            ("Post", (1.5, 1.0, 1.0), (0.2, 0.2, 2.0))):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
        bpy.context.active_object.name = name
        bpy.context.active_object.scale = size
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    s.collection.objects.link(cam)
    cam.location = (6, -2, 2)
    cam.rotation_euler = (Vector((0, 0, 0.5)) - Vector(cam.location)).to_track_quat("-Z", "Y").to_euler()
    s.camera = cam
    return s


def run_rv(out, *args):
    argv = sys.argv
    sys.argv = ["blender", "--", "--out", out, "--res", "32", "--samples", "1", "--points", "3000",
                "--planner", PLANNER, "--heldout-every", "5", "--transparent", "--resume", *args]
    try:
        runpy.run_path(RV, run_name="render_views_check")
    finally:
        sys.argv = argv
    with open(os.path.join(out, "views.json")) as f:
        return json.load(f)


def same_view(a, b):
    return all(a[k] == b[k] for k in ("name", "kind", "matrix_world", "hfov_deg", "shift", "fx", "fy", "cx", "cy"))


root = tempfile.mkdtemp(prefix="extend_checks_")
d1, d2, d3 = (os.path.join(root, n) for n in ("base", "grown", "fresh"))
scene()
v1 = run_rv(d1, "--views", "14")
scene()
v2 = run_rv(d2, "--views", "22", "--extend", os.path.join(d1, "views.json"), "--reuse-from", d1)
scene()
v3 = run_rv(d3, "--views", "22", "--dry-run")
d4 = os.path.join(root, "hires")
scene()
argv0 = sys.argv
v4 = None
sys.argv = ["blender", "--", "--out", d4, "--res", "48", "--samples", "1", "--points", "3000", "--planner", PLANNER,
            "--heldout-every", "5", "--transparent", "--resume", "--views", "14", "--extend", os.path.join(d1, "views.json")]
try:
    runpy.run_path(RV, run_name="render_views_check")
finally:
    sys.argv = argv0
with open(os.path.join(d4, "views.json")) as f:
    v4 = json.load(f)
n1 = len(v1["views"])
base_poses = {json.dumps(v["matrix_world"]) for v in v1["views"]}
new = v2["views"][n1:]
out = {
    "n1": n1, "n2": len(v2["views"]), "n3": len(v3["views"]),
    "prefix_verbatim": all(same_view(a, b) for a, b in zip(v1["views"], v2["views"])),
    "heldout_kept": set(v1["heldout"]) <= set(v2["heldout"]),
    "new_poses_distinct": all(json.dumps(v["matrix_world"]) not in base_poses for v in new),
    "new_kinds": sorted({v["kind"] for v in new}),
    "reused": v2.get("reused_views"), "rendered": v2.get("rendered_views"), "rendered_base": v1.get("rendered_views"),
    "linked": all(os.path.samefile(os.path.join(d1, "images", v["name"]), os.path.join(d2, "images", v["name"]))
                  for v in v1["views"]),
    "all_images": all(os.path.isfile(os.path.join(d2, "images", v["name"])) for v in v2["views"]),
    "extended": v2["plan"].get("extended"), "extended_from": v2.get("extended_from"),
    "sig_json": os.path.isfile(os.path.join(d2, "render_sig.json")),
    "kinds_grown": v2["counts"], "kinds_fresh": v3["counts"],
    # same views at a higher resolution: poses verbatim, pixel intrinsics rescaled, every view rendered again
    "hires_poses_same": [(v["matrix_world"], v["hfov_deg"]) for v in v4["views"]]
                        == [(v["matrix_world"], v["hfov_deg"]) for v in v1["views"]],
    "hires_fx_scaled": all(abs(b["fx"] - a["fx"] * 48 / 32) < 1e-3 for a, b in zip(v1["views"], v4["views"])),
    "hires_rendered": v4.get("rendered_views"), "hires_res": v4["res"],
}
print("RESULT " + json.dumps(out))
