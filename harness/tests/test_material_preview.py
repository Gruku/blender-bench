import json
import subprocess
from pathlib import Path
import types

import pytest

from blenderbench.material_preview import generate_material_preview


def _paths(tmp_path: Path) -> tuple[Path, Path]:
    run = tmp_path / "demo__model__r1__stamp"
    run.mkdir()
    (run / "scene.blend").write_bytes(b"blend")
    blender = tmp_path / "blender.exe"
    blender.write_bytes(b"exe")
    return run, blender


def test_success_replaces_only_preview_artifacts(tmp_path, monkeypatch):
    run, blender = _paths(tmp_path)
    (run / "scene.glb").write_bytes(b"raw evaluator artifact")
    (run / "scene.preview.glb").write_bytes(b"old preview")

    def fake_run(command, **_kwargs):
        output = Path(command[command.index("--output") + 1])
        report = Path(command[command.index("--report") + 1])
        output.write_bytes(b"new baked preview")
        report.write_text(json.dumps({"status": "ok", "output": str(output)}), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.material_preview.subprocess.run", fake_run)
    result = generate_material_preview(run, blender, resolution=512)

    assert result.ok
    assert result.status == "ok"
    assert (run / "scene.glb").read_bytes() == b"raw evaluator artifact"
    assert (run / "scene.preview.glb").read_bytes() == b"new baked preview"
    report = json.loads((run / "material-preview.json").read_text(encoding="utf-8"))
    assert report["output"] == str(run / "scene.preview.glb")


def test_failure_preserves_existing_preview(tmp_path, monkeypatch):
    run, blender = _paths(tmp_path)
    (run / "scene.preview.glb").write_bytes(b"known good")
    monkeypatch.setattr(
        "blenderbench.material_preview.subprocess.run",
        lambda command, **kwargs: subprocess.CompletedProcess(command, 1, "", "bake failed"),
    )

    result = generate_material_preview(run, blender)

    assert not result.ok
    assert "bake failed" in (result.error or "")
    assert (run / "scene.preview.glb").read_bytes() == b"known good"


def test_not_needed_publishes_report_without_duplicate_glb(tmp_path, monkeypatch):
    run, blender = _paths(tmp_path)

    def fake_run(command, **_kwargs):
        report = Path(command[command.index("--report") + 1])
        report.write_text(
            json.dumps({"status": "not_needed", "output": "temporary"}),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr("blenderbench.material_preview.subprocess.run", fake_run)
    result = generate_material_preview(run, blender)

    assert result.ok
    assert result.status == "not_needed"
    assert result.output is None
    assert not (run / "scene.preview.glb").exists()
    report = json.loads((run / "material-preview.json").read_text(encoding="utf-8"))
    assert report["status"] == "not_needed"
    assert report["output"] is None


def test_preview_exporter_applies_modifiers():
    # The bake script runs inside Blender (bpy unavailable here), so lock the
    # export flags at the source level: the preview GLB must ship evaluated
    # geometry to match the render, not the un-applied base cage.
    source = (
        Path(__file__).resolve().parents[1]
        / "blenderbench" / "blender" / "material_preview_bpy.py"
    ).read_text(encoding="utf-8")
    # The flags themselves live in the shared writer (pinned in test_glb_export.py).
    assert "glb_export(output, export_collection)" in source
    assert "bpy.ops.export_scene.gltf" not in source


def test_rejects_unsafe_resolution_without_launching(tmp_path, monkeypatch):
    run, blender = _paths(tmp_path)
    monkeypatch.setattr(
        "blenderbench.material_preview.subprocess.run",
        lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("must not launch")),
    )
    assert not generate_material_preview(run, blender, resolution=32).ok
    assert not generate_material_preview(run, blender, resolution=4097).ok


def _bpy_stub_module(monkeypatch):
    import importlib.util
    import sys
    import types
    stub = types.ModuleType("bpy")
    stub.data = types.SimpleNamespace(materials=[])
    stub.context = types.SimpleNamespace()
    stub.ops = types.SimpleNamespace()
    stub.types = types.SimpleNamespace(Material=object, Object=object)
    for name in ("bmesh", "mathutils"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, "bpy", stub)
    path = (Path(__file__).resolve().parents[1] / "blenderbench" / "blender"
            / "material_preview_bpy.py")
    spec = importlib.util.spec_from_file_location("material_preview_bpy_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.bpy = stub
    return mod


class _Mat:
    def __init__(self, name):
        self.name = name


def _bake_module(monkeypatch, *, instances=(), groups=(), objects=()):
    try:
        mod = _bpy_stub_module(monkeypatch)
    except Exception as exc:  # script needs more of bpy than the stub offers
        pytest.skip(f"bake script not importable without Blender: {exc}")
    mod.bpy.types.Material = _Mat
    mod.bpy.context.evaluated_depsgraph_get = lambda: types.SimpleNamespace(
        object_instances=[types.SimpleNamespace(object=o) for o in instances])
    mod.bpy.data.node_groups = list(groups)
    mod.bpy.data.objects = list(objects)
    for o in list(objects) + list(instances):
        if not hasattr(o, "evaluated_get"):
            o.evaluated_get = lambda dg, _o=o: _o
    monkeypatch.setattr(mod, "_ensure_object_mode", lambda: None)
    return mod


def _mesh_obj(slots, face_slots, kind="MESH"):
    polys = [types.SimpleNamespace(material_index=i) for i in face_slots]
    return types.SimpleNamespace(
        type=kind, material_slots=[types.SimpleNamespace(material=m) for m in slots],
        data=types.SimpleNamespace(polygons=polys), modifiers=[])


def test_unassigned_materials_are_not_bake_candidates(monkeypatch):
    used, unused = _Mat("Used"), _Mat("Unused")
    # Unused sits in a slot, but no evaluated face points at it.
    obj = _mesh_obj([used, unused], [0, 0])
    mod = _bake_module(monkeypatch, instances=[obj], objects=[obj])
    report = {"skipped": []}
    assert mod._drop_unassigned([used, unused], report) == [used]
    assert report["skipped"][0]["material"] == "Unused"


def test_material_from_geometry_nodes_set_material_is_kept(monkeypatch):
    gn_mat = _Mat("GN")
    node = types.SimpleNamespace(material=gn_mat, inputs=[])
    group = types.SimpleNamespace(nodes=[node])
    # Not on any base-mesh face and not (yet) on evaluated faces: the node group names it.
    mod = _bake_module(monkeypatch, instances=[_mesh_obj([], [])], groups=[group])
    assert mod._drop_unassigned([gn_mat], {"skipped": []}) == [gn_mat]


def test_material_on_evaluated_gn_mesh_is_kept(monkeypatch):
    gn_mat = _Mat("GN")
    evaluated = _mesh_obj([gn_mat], [0, 0, 0])  # evaluated geometry carries the slot
    mod = _bake_module(monkeypatch, instances=[evaluated])
    assert mod._drop_unassigned([gn_mat], {"skipped": []}) == [gn_mat]


def test_material_on_collection_instance_is_kept(monkeypatch):
    inst_mat = _Mat("Inst")
    # object_instances yields the instanced object even though the instancer is an empty.
    empty = types.SimpleNamespace(type="EMPTY", material_slots=[], data=None, modifiers=[])
    instanced = _mesh_obj([inst_mat], [0])
    mod = _bake_module(monkeypatch, instances=[empty, instanced])
    assert mod._drop_unassigned([inst_mat], {"skipped": []}) == [inst_mat]


def test_non_mesh_object_slots_are_conservatively_kept(monkeypatch):
    curve_mat = _Mat("Curve")
    curve = _mesh_obj([curve_mat], [], kind="CURVE")
    mod = _bake_module(monkeypatch, instances=[curve])
    assert mod._drop_unassigned([curve_mat], {"skipped": []}) == [curve_mat]


def test_modifier_input_reference_is_kept(monkeypatch):
    m = _Mat("ModIn")
    obj = _mesh_obj([], [])
    obj.modifiers = [types.SimpleNamespace(keys=lambda: ["Input_2"], __getitem__=None)]

    class Mod:
        def keys(self):
            return ["Input_2"]

        def __getitem__(self, key):
            return m

    obj.modifiers = [Mod()]
    mod = _bake_module(monkeypatch, instances=[obj], objects=[obj])
    assert mod._drop_unassigned([m], {"skipped": []}) == [m]


def test_depsgraph_failure_keeps_all_candidates(monkeypatch):
    m = _Mat("X")
    mod = _bake_module(monkeypatch)
    mod.bpy.context.evaluated_depsgraph_get = lambda: (_ for _ in ()).throw(RuntimeError("no"))
    assert mod._drop_unassigned([m], {"skipped": []}) == [m]


def test_hidden_objects_still_count_as_using_their_materials(monkeypatch):
    # Eye-hidden (hide_set) and hide_viewport objects are absent from the viewport depsgraph
    # (no object_instances, evaluated_get raises) yet still render and export.
    vis_mat, eye_mat, vp_mat, unused = _Mat("vis"), _Mat("eye"), _Mat("vp"), _Mat("unused")
    visible = _mesh_obj([vis_mat, unused], [0, 0])
    eye = _mesh_obj([eye_mat], [0])
    vp = _mesh_obj([vp_mat], [0])

    def not_in_depsgraph(dg):
        raise RuntimeError("object is not in the depsgraph")

    eye.evaluated_get = vp.evaluated_get = not_in_depsgraph
    mod = _bake_module(monkeypatch, instances=[visible], objects=[visible, eye, vp])
    report = {"skipped": []}
    kept = mod._drop_unassigned([vis_mat, eye_mat, vp_mat, unused], report)
    assert kept == [vis_mat, eye_mat, vp_mat]
    assert [k["material"] for k in report["skipped"]] == ["unused"]


def test_evaluated_copy_of_material_matches_original(monkeypatch):
    orig = _Mat("M")
    cow = _Mat("M")
    cow.original = orig  # evaluated objects expose copy-on-write material copies
    obj = _mesh_obj([cow], [0])
    mod = _bake_module(monkeypatch, instances=[obj])
    assert mod._drop_unassigned([orig], {"skipped": []}) == [orig]
