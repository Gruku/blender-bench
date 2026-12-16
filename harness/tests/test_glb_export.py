# User intent: glb-deliverable tasks are judged from exactly their `export` collection;
# these tests pin how that choice is plumbed from the task to every GLB writer and how a
# missing/empty collection falls back to the whole scene and is recorded.
import importlib.util
import json
import re
import subprocess
import sys
import types
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from blenderbench.artifacts import RunDir
from blenderbench.capture import (
    EXPORT_COLLECTION, CaptureSettings, build_capture_source, collect_result,
    export_collection_for, glb_export_record, run as capture_run,
)
from blenderbench.material_preview import generate_material_preview, run_export_collection
from blenderbench.protocol import oneshot_export_kwargs
from blenderbench.tasks import load_task

ROOT = Path(__file__).resolve().parents[2]
BLENDER_DIR = ROOT / "harness" / "blenderbench" / "blender"
GLB_TASKS = ("sculpt-to-game-asset", "mobile-hero", "mobile-hero-from-concept",
             "stylized-chest", "forest-level-tile", "field-camp-kit")


# --- fake bpy for the pure-bpy writer ----------------------------------------------

class _Polys(list):
    def foreach_get(self, attr, out):
        assert attr == "loop_total"
        out[:] = list(self)


class _Obj:
    def __init__(self, name, type="MESH", loops=(4,), instance=None, hidden=False):
        self.name = self.name_full = name
        self.type = type
        self.data = SimpleNamespace(polygons=_Polys(loops if type == "MESH" else ()))
        self.instance_type = "COLLECTION" if instance is not None else "NONE"
        self.instance_collection = instance
        self.original = self
        self.hidden, self.selected = hidden, False
        self.hide_viewport = self.hide_select = False

    # Like Blender, a hidden or unselectable object ignores select_set(True).
    def select_set(self, value):
        self.selected = bool(value) and not self.hidden and not self.hide_select

    def select_get(self):
        return self.selected

    def hide_get(self):
        return self.hidden

    def hide_set(self, value):
        self.hidden = value


class _Coll:
    def __init__(self, name, objects=(), children=()):
        self.name = self.name_full = name
        self.objects = list(objects)
        self.children = list(children)
        self.hide_viewport = self.hide_select = False

    @property
    def all_objects(self):
        out = list(self.objects)
        for child in self.children:
            out += [o for o in child.all_objects if o not in out]
        return out

    @property
    def children_recursive(self):
        out = []
        for child in self.children:
            out += [child] + child.children_recursive
        return out


class _Layer:
    def __init__(self, coll):
        self.collection = coll
        self.children = [_Layer(c) for c in coll.children]
        self.exclude = self.hide_viewport = False


class _ViewObjects(list):
    active = None

    def __contains__(self, name):
        return any(o.name == name for o in self)


def _writer(monkeypatch, collections, scene_objects, instances=None):
    """Load glb_export.py against a fake bpy; returns (module, recorded export calls).
    Each call records the exporter kwargs plus the names selected at export time."""
    calls = []
    root = _Coll("Scene Collection", children=collections)
    if instances is None:
        instances = [SimpleNamespace(object=o, is_instance=False, parent=None)
                     for o in scene_objects]
    view_objects = _ViewObjects(scene_objects)
    view_layer = SimpleNamespace(objects=view_objects, layer_collection=_Layer(root),
                                 update=lambda: None)

    def gltf(**kw):
        calls.append(dict(kw, selected=sorted(o.name for o in view_objects if o.selected)))

    bpy = types.ModuleType("bpy")
    bpy.context = SimpleNamespace(
        scene=SimpleNamespace(collection=root, objects=list(scene_objects)),
        view_layer=view_layer,
        evaluated_depsgraph_get=lambda: SimpleNamespace(object_instances=instances))
    bpy.ops = SimpleNamespace(export_scene=SimpleNamespace(gltf=gltf))
    monkeypatch.setitem(sys.modules, "bpy", bpy)
    spec = importlib.util.spec_from_file_location("glb_export_under_test",
                                                  BLENDER_DIR / "glb_export.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod, calls


def test_whole_scene_export_is_unchanged_without_a_collection(monkeypatch):
    cube = _Obj("Cube")
    mod, calls = _writer(monkeypatch, [_Coll("export", [cube])], [cube])
    assert mod.glb_export("out.glb", None) is None
    assert calls == [{"filepath": "out.glb", "export_format": "GLB", "export_cameras": True,
                      "export_lights": True, "export_apply": True, "selected": []}]


def test_collection_export_writes_only_the_collection(monkeypatch):
    body = _Obj("hero_body", loops=(3, 4, 4), hidden=True)   # 1 + 2 + 2 triangles
    rig = _Obj("hero_rig", type="ARMATURE")
    rig.hide_select = True
    lamp = _Obj("Key", type="LIGHT")
    ground = _Obj("Ground", loops=(4,) * 50)
    ground.selected = True                               # the user's selection
    gear = _Coll("gear", [_Obj("axe", loops=(4,))])
    gear.hide_select = True
    export = _Coll("Export", [body, rig, lamp], children=[gear])
    mod, calls = _writer(monkeypatch, [export, _Coll("props", [ground])],
                         [body, rig, lamp, ground, gear.objects[0]])
    layer = mod.bpy.context.view_layer.layer_collection.children[0].children[0]
    layer.exclude = True                                 # gear excluded from the view layer
    record = mod.glb_export("out.glb", "export")         # case-insensitive match
    assert record == {"collection": "Export", "objects": 3, "triangles": 7, "fallback": False}
    # Exported by selection (keeps instanced geometry), hidden/unselectable lifted for it.
    assert "collection" not in calls[0] and calls[0]["use_selection"] is True
    assert calls[0]["selected"] == ["axe", "hero_body", "hero_rig"]
    assert calls[0]["export_cameras"] is False and calls[0]["export_lights"] is False
    assert calls[0]["export_apply"] is True
    # ...and the scene is put back exactly as it was.
    assert body.hidden and rig.hide_select and gear.hide_select and layer.exclude
    assert [o.name for o in mod.bpy.context.view_layer.objects if o.selected] == ["Ground"]


def test_exact_name_wins_over_other_casings(monkeypatch):
    a, b = _Obj("a"), _Obj("b")
    mod, _ = _writer(monkeypatch, [_Coll("EXPORT", [a]), _Coll("export", [b])], [a, b])
    assert mod.glb_find_export_collection("export").name == "export"
    assert mod.glb_find_export_collection("export.001") is None


def test_missing_collection_falls_back_to_whole_scene_and_says_so(monkeypatch):
    cube, plane = _Obj("Cube", loops=(4,) * 6), _Obj("Plane")
    mod, calls = _writer(monkeypatch, [_Coll("Collection", [cube, plane])], [cube, plane])
    record = mod.glb_export("out.glb", "export")
    assert record == {"collection": None, "objects": 2, "triangles": 14,
                      "fallback": True, "reason": "missing"}
    assert "use_selection" not in calls[0] and calls[0]["export_cameras"] is True


def test_collection_without_geometry_counts_as_empty(monkeypatch):
    cube, empty = _Obj("Cube"), _Obj("spawn", type="EMPTY")
    mod, calls = _writer(monkeypatch, [_Coll("export", [empty]), _Coll("c", [cube])],
                         [cube, empty])
    record = mod.glb_export("out.glb", "export")
    assert record["fallback"] is True and record["reason"] == "empty"
    assert "use_selection" not in calls[0] and calls[0]["selected"] == []


def test_instanced_props_count_toward_the_collection(monkeypatch):
    tree = _Obj("tree_src", loops=(4, 4))
    source = _Coll("tree_source", [tree])
    inst1 = _Obj("tree.001", type="EMPTY", instance=source)
    inst2 = _Obj("tree.002", type="EMPTY", instance=source)
    export = _Coll("export", [inst1, inst2])
    instances = [SimpleNamespace(object=tree, is_instance=True, parent=inst1),
                 SimpleNamespace(object=tree, is_instance=True, parent=inst2),
                 SimpleNamespace(object=tree, is_instance=False, parent=None)]
    mod, _ = _writer(monkeypatch, [export, source], [inst1, inst2, tree], instances)
    assert {o.name for o in mod.glb_export_objects(export)} == {"tree.001", "tree.002", "tree_src"}
    record = mod.glb_export("out.glb", "export")
    # Two instances of a 4-triangle tree; the source object itself is not under `export`.
    assert record == {"collection": "export", "objects": 2, "triangles": 8, "fallback": False}


# --- harness plumbing ------------------------------------------------------------------

def test_export_collection_follows_the_task_deliverable():
    assert export_collection_for(SimpleNamespace(deliverable="glb")) == EXPORT_COLLECTION == "export"
    assert export_collection_for(SimpleNamespace(deliverable="scene")) is None
    assert export_collection_for(None) is None
    assert oneshot_export_kwargs(SimpleNamespace(deliverable="glb")) == {"export_collection": "export"}
    # A scene task asks for no GLB at all (outputs.outputs_for); no task keeps the legacy whole-scene GLB.
    assert oneshot_export_kwargs(SimpleNamespace(deliverable="scene")) == {"export_glb": False}
    assert oneshot_export_kwargs(None) == {}


def test_capture_source_carries_the_collection_and_compiles(tmp_path):
    run_dir = RunDir(tmp_path, "run-glb")
    src = build_capture_source(CaptureSettings(), run_dir, export_collection="export")
    assert "'export_collection': 'export'" in src
    compile(src, "capture", "exec")


class _MCP:
    def __init__(self, run_dir):
        self.run_dir, self.code = run_dir, None

    async def call_tool(self, name, args):
        from blenderbench.mcp_client import ToolResult
        self.code = args["code"]
        renders = self.run_dir.path / "renders"
        renders.mkdir(parents=True, exist_ok=True)
        (renders / "capture_result.json").write_text(json.dumps({
            "camera": "model", "error": None,
            "glb_export": {"collection": "export", "objects": 2, "triangles": 900,
                           "fallback": False}}))
        return ToolResult(text="ok", image_b64=None, is_error=False)


async def test_agentic_capture_exports_the_collection_for_glb_tasks(tmp_path):
    run_dir = RunDir(tmp_path, "run-agentic")
    mcp = _MCP(run_dir)
    res = await capture_run(mcp, run_dir, CaptureSettings(),
                            task=SimpleNamespace(deliverable="glb", capture="stills"))
    assert "'export_collection': 'export'" in mcp.code
    assert res.to_metrics()["glb_export"] == {"collection": "export", "objects": 2,
                                              "triangles": 900, "fallback": False}
    await capture_run(mcp, run_dir, CaptureSettings(),
                      task=SimpleNamespace(deliverable="scene", capture="stills"))
    assert "'export_collection': None" in mcp.code


def _sidecar(run_path, payload):
    renders = run_path / "renders"
    renders.mkdir(parents=True, exist_ok=True)
    (renders / "capture_result.json").write_text(json.dumps(payload), encoding="utf-8")


def test_collect_result_records_fallback_and_omits_the_key_for_old_runs(tmp_path):
    run = SimpleNamespace(path=tmp_path / "r")
    _sidecar(run.path, {"camera": "model",
                        "glb_export": {"collection": None, "objects": 5, "triangles": 12,
                                       "fallback": True, "reason": "missing"}})
    m = collect_result(run, CaptureSettings()).to_metrics()
    assert m["glb_export"] == {"collection": None, "objects": 5, "triangles": 12,
                               "fallback": True, "reason": "missing"}
    _sidecar(run.path, {"camera": "model"})          # pre-feature / scene task sidecar
    assert "glb_export" not in collect_result(run, CaptureSettings()).to_metrics()


def test_glb_export_record_tolerates_malformed_values():
    assert glb_export_record(None) is None
    assert glb_export_record("export") is None
    assert glb_export_record({"collection": "", "objects": "3", "triangles": True}) == {
        "collection": None, "objects": None, "triangles": None, "fallback": True}


def test_launchers_pass_the_collection_only_when_set(tmp_path):
    import blenderbench.blender.launcher as launcher
    cmds = []
    with patch("blenderbench.blender.launcher.subprocess.Popen") as popen:
        popen.side_effect = lambda cmd, **kw: cmds.append(cmd) or SimpleNamespace(
            pid=1, wait=lambda timeout=None: 0, poll=lambda: 0)
        for collection in (None, "export"):
            launcher.run_oneshot_subprocess(Path("blender"), tmp_path / "x.py", tmp_path / "s.py",
                                            tmp_path, CaptureSettings(), 5, tmp_path / "a.log",
                                            export_collection=collection)
            launcher.run_rerender_subprocess(Path("blender"), tmp_path / "x.py", tmp_path / "s.blend",
                                             tmp_path, CaptureSettings(), 5, tmp_path / "b.log",
                                             export_collection=collection)
    assert all("--export-collection" not in c for c in cmds[:2])
    for c in cmds[2:]:
        assert c[c.index("--export-collection") + 1] == "export"


def test_rerender_passes_the_collection_for_glb_tasks(tmp_path, monkeypatch):
    from blenderbench.blender.launcher import OneshotExec
    from blenderbench.rerender import capture_headless
    seen = {}

    def fake_launch(*args, **kwargs):
        seen.update(kwargs)
        return OneshotExec(returncode=1, timed_out=False)

    monkeypatch.setattr("blenderbench.rerender.run_rerender_subprocess", fake_launch)
    (tmp_path / "scene.blend").write_bytes(b"x")
    config = SimpleNamespace(blender_exe=Path("blender"), capture=CaptureSettings())
    glb = SimpleNamespace(deliverable="glb", capture="stills", prompt_version="v2")
    capture_headless(tmp_path, config, glb)                  # crash recovery: current prompt
    assert seen["export_collection"] == "export"
    capture_headless(tmp_path, config, glb, metrics={"prompt_version": "v1", "capture": {}})
    assert seen["export_collection"] is None                  # a v1 run keeps its whole scene
    capture_headless(tmp_path, config, SimpleNamespace(deliverable="scene", capture="stills"))
    assert seen["export_collection"] is None


def test_rerender_reproduces_how_the_run_was_asked():
    from blenderbench.rerender import export_collection_for_run
    glb = SimpleNamespace(deliverable="glb", prompt_version="v2")
    assert export_collection_for_run(glb, None) == "export"
    assert export_collection_for_run(glb, {"prompt_version": "v2"}) == "export"
    assert export_collection_for_run(glb, {"prompt_version": "v1"}) is None
    assert export_collection_for_run(glb, {}) is None          # predates prompt_version: v1
    # Captured with the collection already (e.g. a later compatible v3 re-captured): keep it.
    assert export_collection_for_run(glb, {"prompt_version": "v1", "capture": {
        "glb_export": {"collection": "export", "fallback": False}}}) == "export"
    assert export_collection_for_run(SimpleNamespace(deliverable="scene", prompt_version="v2"),
                                     {"prompt_version": "v2"}) is None


def test_preview_follows_the_collection_the_capture_used(tmp_path, monkeypatch):
    run = tmp_path / "demo__m__r1__stamp"
    run.mkdir()
    (run / "scene.blend").write_bytes(b"blend")
    blender = tmp_path / "blender.exe"
    blender.write_bytes(b"exe")
    commands = []
    monkeypatch.setattr("blenderbench.material_preview.subprocess.run",
                        lambda command, **kw: commands.append(command)
                        or subprocess.CompletedProcess(command, 1, "", "stop"))

    assert run_export_collection(run) is None                 # old run: no record anywhere
    generate_material_preview(run, blender)
    _sidecar(run, {"glb_export": {"collection": None, "fallback": True}})
    assert run_export_collection(run) is None                 # fallback: whole scene
    _sidecar(run, {"glb_export": {"collection": "Export", "fallback": False}})
    assert run_export_collection(run) == "Export"
    generate_material_preview(run, blender)
    assert "--export-collection" not in commands[0]
    assert commands[1][commands[1].index("--export-collection") + 1] == "Export"
    (run / "renders" / "capture_result.json").unlink()        # metrics.json is the backup
    (run / "metrics.json").write_text(json.dumps({"capture": {"glb_export": {
        "collection": "export", "fallback": False}}}), encoding="utf-8")
    assert run_export_collection(run) == "export"


def _preview_module(monkeypatch):
    stub = types.ModuleType("bpy")
    stub.data = SimpleNamespace(materials=[], objects=[])
    stub.context = SimpleNamespace()
    stub.ops = SimpleNamespace()
    stub.types = SimpleNamespace(Material=object, Object=object)
    for name in ("bmesh", "mathutils"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, "bpy", stub)
    spec = importlib.util.spec_from_file_location("material_preview_scope_under_test",
                                                  BLENDER_DIR / "material_preview_bpy.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.bpy = stub
    return mod


class _PreviewObj:
    def __init__(self, name, material):
        self.name, self.type = name, "MESH"
        self.material_slots = [SimpleNamespace(material=material)]
        self.data = SimpleNamespace(polygons=[SimpleNamespace(material_index=0)])

    def as_pointer(self):
        return id(self)


def test_preview_bakes_only_the_export_collection_and_deletes_nothing(monkeypatch):
    mod = _preview_module(monkeypatch)
    mat = types.new_class("Proc")              # hashable stand-in for a Material
    asset, cutter, ground = (_PreviewObj("asset", mat), _PreviewObj("cutter", mat),
                             _PreviewObj("ground", mat))
    export = _Coll("export", [asset])
    mod.bpy.context.scene = SimpleNamespace(
        objects=[asset, cutter, ground],
        collection=SimpleNamespace(children_recursive=[export, _Coll("helpers", [cutter, ground])]))
    monkeypatch.setattr(mod, "glb_find_export_collection", lambda name: export)
    monkeypatch.setattr(mod, "glb_export_objects", lambda coll: list(coll.all_objects))
    monkeypatch.setattr(mod, "_convert_material_users_to_mesh", lambda material: None)
    report = {}
    assert mod._scope_to_export_collection("export", report) == "export"
    single, multi = mod._material_objects(mat)
    # The cutter shares the material yet is never joined into the asset, and stays in the scene.
    assert single == [asset] and multi == []
    assert mod.bpy.context.scene.objects == [asset, cutter, ground]
    assert report == {"export_collection": "export"}


# --- the six glb tasks -----------------------------------------------------------------

def _body(raw: str) -> str:
    lines = raw.splitlines()
    start = 1 if lines[0].strip() == "---" else 0
    sep = next(i for i in range(start, len(lines)) if lines[i].strip() == "---")
    return "\n".join(lines[sep + 1:]).strip()


@pytest.mark.parametrize("task_id", GLB_TASKS)
def test_glb_tasks_ask_for_the_export_collection_as_a_compatible_v2(task_id):
    path = ROOT / "tasks" / f"{task_id}.md"
    task = load_task(path)
    assert task.deliverable == "glb"
    # Judged COMPATIBLE (ruling 2026-11-24): v1 already told models the scene is exported.
    assert "v2" not in task.prompt_breaking
    assert "collection named exactly `export`" in task.prompt
    # A task that has moved past v2 (mobile-hero v3) keeps its v2 body as an archived snapshot.
    v2_raw = path.read_text(encoding="utf-8")
    if task.prompt_version != "v2":
        v2_raw = (ROOT / "tasks" / "_versions" / task_id / "v2.md").read_text(encoding="utf-8")
        assert v2_raw.splitlines()[0] == "prompt_version: v2"
    # v1 is archived verbatim; v2 is v1 plus exactly one Export paragraph.
    archive = (ROOT / "tasks" / "_versions" / task_id / "v1.md").read_text(encoding="utf-8")
    assert archive.splitlines()[0] == "prompt_version: v1"
    v1 = _body(archive)
    v2 = _body(v2_raw)
    paragraphs = re.split(r"\n\s*\n", v2)
    exports = [p for p in paragraphs if p.startswith("Export.")]
    assert len(exports) == 1
    assert "\n\n".join(p for p in paragraphs if not p.startswith("Export.")) == v1
