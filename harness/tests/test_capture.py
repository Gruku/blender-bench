import asyncio
import json

import blenderbench.capture as capture_mod
from blenderbench.artifacts import RunDir
from blenderbench.capture import (
    CaptureSettings, build_capture_source, collect_result, hero_is_blank,
    verify_output)
from blenderbench.mcp_client import vendored_addon_version


def _write_capture_sidecar(run_dir: RunDir, extra: dict) -> None:
    """Lay down the minimal artifacts collect_result expects, plus a
    capture_result.json carrying `extra` (fakes the bpy result channel)."""
    renders = run_dir.path / "renders"
    (renders / "hero.png").write_bytes(b"PNG")
    for i in range(4):
        (renders / f"turn_{i:02d}.png").write_bytes(b"PNG")
    (run_dir.path / "scene.glb").write_bytes(b"glTF")
    (run_dir.path / "lighting.json").write_text("{}")
    sidecar = {"camera": "model", "hero": True, "turntable": 4,
               "glb": True, "error": None}
    sidecar.update(extra)
    (renders / "capture_result.json").write_text(json.dumps(sidecar))


def test_collect_result_reads_blender_version(tmp_path):
    run_dir = RunDir(tmp_path, "run-bv")
    _write_capture_sidecar(run_dir, {"blender_version": "5.1.0"})
    result = collect_result(run_dir, CaptureSettings())
    assert result.blender_version == "5.1.0"
    # It stays OUT of the capture dict — provenance surfaces at the top level.
    assert "blender_version" not in result.to_metrics()


def test_collect_result_blender_version_absent_is_none(tmp_path):
    # An old sidecar predating the field must not crash and yields None.
    run_dir = RunDir(tmp_path, "run-old")
    _write_capture_sidecar(run_dir, {})
    assert collect_result(run_dir, CaptureSettings()).blender_version is None


def test_vendored_addon_version_is_dotted_string():
    v = vendored_addon_version()
    assert v == "1.0.0"


from blenderbench.capture import CaptureSettings, verify_output


def test_capture_settings_defaults():
    s = CaptureSettings.from_raw({})
    assert s.engine == "CYCLES"
    assert s.resolution == 1536
    assert s.samples == 64
    assert s.device == "GPU"
    assert s.compute_backend == "AUTO"
    assert s.turntable_frames == 4


def test_capture_settings_override_from_raw():
    s = CaptureSettings.from_raw({"resolution": 512, "samples": 16})
    assert s.resolution == 512
    assert s.samples == 16
    assert s.engine == "CYCLES"   # untouched default


def test_verify_output_none_when_file_present(tmp_path):
    f = tmp_path / "scene.blend"
    f.write_bytes(b"BLENDER-data")
    assert verify_output(f, "scene.blend") is None


def test_verify_output_error_when_missing(tmp_path):
    err = verify_output(tmp_path / "nope.blend", "scene.blend")
    assert err is not None and "scene.blend" in err


def test_verify_output_error_when_empty(tmp_path):
    f = tmp_path / "empty.png"
    f.write_bytes(b"")
    err = verify_output(f, "hero")
    assert err is not None and "hero" in err


from blenderbench.artifacts import RunDir
from blenderbench.capture import build_capture_source, CaptureSettings


def test_build_capture_source_injects_params(tmp_path):
    run_dir = RunDir(tmp_path, "run-x")
    src = build_capture_source(CaptureSettings(resolution=512, turntable_frames=3), run_dir)
    assert "CAPTURE_PARAMS = {" in src
    assert "'resolution': 512" in src
    assert "'turntable_frames': 3" in src
    assert "'engine': 'CYCLES'" in src
    assert "'device': 'GPU'" in src
    assert "'compute_backend': 'AUTO'" in src
    # forward-slash paths, no double backslashes
    assert "\\\\" not in src
    assert "renders" in src
    assert "scene.glb" in src
    # the bpy body is appended after the header
    assert "import bpy" in src
    assert src.strip().endswith("main()")


import ast


def test_build_capture_source_is_valid_python(tmp_path):
    run_dir = RunDir(tmp_path, "run-y")
    src = build_capture_source(CaptureSettings(), run_dir)
    ast.parse(src)   # raises SyntaxError if the header/body concat is malformed


def test_completed_sidecar_recovers_lost_mcp_response(tmp_path, monkeypatch):
    run_dir = RunDir(tmp_path, "lost-response")
    settings = CaptureSettings(resolution=16, samples=1, turntable_frames=1)

    class LostResponseMCP:
        pending_task = None

        async def call_tool(self, name, arguments):
            assert name == "execute_blender_code"
            self.pending_task = asyncio.current_task()
            renders = run_dir.path / "renders"
            renders.mkdir(parents=True, exist_ok=True)
            (renders / "hero.png").write_bytes(b"hero")
            (renders / "turn_00.png").write_bytes(b"turn")
            (run_dir.path / "scene.glb").write_bytes(b"glb")
            (run_dir.path / "lighting.json").write_text("{}", encoding="utf-8")
            (renders / "capture_result.json").write_text(
                json.dumps({"camera": "model"}), encoding="utf-8"
            )
            await asyncio.Event().wait()

    monkeypatch.setattr(capture_mod, "CAPTURE_RESULT_POLL_S", 0.001)
    monkeypatch.setattr(capture_mod, "CAPTURE_RESPONSE_GRACE_S", 0.001)
    mcp = LostResponseMCP()

    async def exercise():
        result = await capture_mod.run(mcp, run_dir, settings)
        assert result.ok is True
        assert result.hero == "renders/hero.png"
        assert result.glb == "scene.glb"
        # The recovery path must reap the abandoned call itself — an in-flight
        # request left pending at session close leaks the transport's cancel
        # scope into the run task and destroys a completed run.
        assert mcp.pending_task is not None
        assert mcp.pending_task.cancelled()

    asyncio.run(exercise())


def test_build_capture_source_bundles_lighting(tmp_path):
    # capture_bpy calls collect_lighting but can't import it (one-shot exec()s
    # it verbatim), so the lighting module must be bundled into the same source.
    run_dir = RunDir(tmp_path, "run-lit")
    src = build_capture_source(CaptureSettings(), run_dir)
    assert "def collect_lighting(" in src
    assert "_capture_lighting(p, result)" in src


import json as _json

from blenderbench.capture import CaptureResult, run as capture_run
from blenderbench.mcp_client import ToolResult


class _CaptureMCP:
    """Simulates Blender: on execute_blender_code, writes the sidecar + fake
    non-empty output files into the run dir's renders/ and scene.glb."""

    def __init__(self, run_dir, camera="model", frames=4,
                 write_hero=True, write_glb=True):
        self.run_dir = run_dir
        self.camera = camera
        self.frames = frames
        self.write_hero = write_hero
        self.write_glb = write_glb
        self.last_code = None

    async def call_tool(self, name, arguments):
        self.last_code = arguments["code"]
        renders = self.run_dir.path / "renders"
        renders.mkdir(parents=True, exist_ok=True)
        if self.write_hero:
            (renders / "hero.png").write_bytes(b"PNG-hero")
        for i in range(self.frames):
            (renders / f"turn_{i:02d}.png").write_bytes(b"PNG-turn")
        if self.write_glb:
            (self.run_dir.path / "scene.glb").write_bytes(b"glTF-bin")
        (renders / "capture_result.json").write_text(_json.dumps({
            "camera": self.camera, "hero": self.write_hero,
            "turntable": self.frames, "glb": self.write_glb, "error": None,
        }))
        return ToolResult(text="ok", image_b64=None, is_error=False)


async def test_capture_run_sends_execute_blender_code(tmp_path):
    run_dir = RunDir(tmp_path, "run-a")
    mcp = _CaptureMCP(run_dir)
    await capture_run(mcp, run_dir, CaptureSettings())
    assert "CAPTURE_PARAMS" in mcp.last_code
    assert "export_scene.gltf" in mcp.last_code
    # Export flags live in the bundled glb_export.py (pinned in test_glb_export.py).
    assert "def glb_export(" in mcp.last_code
    assert "'export_collection': None" in mcp.last_code


async def test_capture_run_model_camera_metrics(tmp_path):
    run_dir = RunDir(tmp_path, "run-b")
    res = await capture_run(_CaptureMCP(run_dir, camera="model"), run_dir,
                            CaptureSettings())
    m = res.to_metrics()
    assert m["ok"] is True
    assert m["camera"] == "model"
    assert m["model_set_camera"] is True
    assert m["hero"] == "renders/hero.png"
    assert m["turntable"] == [f"renders/turn_{i:02d}.png" for i in range(4)]
    assert m["turntable_standardized"] is True
    assert m["glb"] == "scene.glb"
    assert m["error"] is None
    assert m["engine"] == "CYCLES"


async def test_capture_run_fallback_camera_metrics(tmp_path):
    run_dir = RunDir(tmp_path, "run-c")
    res = await capture_run(_CaptureMCP(run_dir, camera="fallback"), run_dir,
                            CaptureSettings())
    m = res.to_metrics()
    assert m["camera"] == "fallback"
    assert m["model_set_camera"] is False
    assert m["ok"] is True   # fallback still produces a valid hero


async def test_capture_run_missing_hero_sets_not_ok(tmp_path):
    run_dir = RunDir(tmp_path, "run-d")
    res = await capture_run(_CaptureMCP(run_dir, write_hero=False), run_dir,
                            CaptureSettings())
    m = res.to_metrics()
    assert m["ok"] is False
    assert m["hero"] is None
    assert m["error"] is not None


async def test_capture_run_survives_dead_blender(tmp_path):
    class _DeadMCP:
        async def call_tool(self, name, arguments):
            raise RuntimeError("connection closed")

    run_dir = RunDir(tmp_path, "run-e")
    res = await capture_run(_DeadMCP(), run_dir, CaptureSettings())
    m = res.to_metrics()
    assert m["ok"] is False
    assert "blender not available" in m["error"]


import json
from blenderbench.capture import collect_result


class _FakeRunDir:
    def __init__(self, path):
        self.path = path


def _seed(tmp_path, sidecar: dict, files: list[str]):
    renders = tmp_path / "renders"
    renders.mkdir(parents=True, exist_ok=True)
    (renders / "capture_result.json").write_text(json.dumps(sidecar), encoding="utf-8")
    for rel in files:
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")
    return _FakeRunDir(tmp_path)


def test_collect_result_all_present(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    result = collect_result(run_dir, settings)
    assert result.ok is True
    assert result.model_set_camera is True
    assert result.hero == "renders/hero.png"
    assert len(result.turntable) == 4
    assert result.glb == "scene.glb"
    assert result.engine == "CYCLES"


def test_collect_result_missing_sidecar_is_error(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    (tmp_path / "renders").mkdir(parents=True)
    result = collect_result(_FakeRunDir(tmp_path), settings)
    assert result.ok is False
    assert "capture_result.json missing" in result.error


def test_collect_result_partial_turntable_not_ok(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "fallback", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "scene.glb"],
    )
    result = collect_result(run_dir, settings)
    assert result.ok is False
    assert result.model_set_camera is False
    assert len(result.turntable) == 1


def test_collect_result_propagates_code_error(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    result = collect_result(run_dir, settings, code_error="boom")
    assert result.ok is False
    assert result.error == "boom"


def test_collect_result_missing_glb_is_non_fatal(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png"],
    )
    result = collect_result(run_dir, settings)
    metrics = result.to_metrics()
    assert result.ok is True
    assert metrics["glb"] is None
    assert metrics["error"] is None
    assert "glb" in (metrics["glb_note"] or "").lower()


def test_collect_result_glb_error_recorded_as_note_not_error(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None,
         "glb_error": "glb export failed: boom"},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png"],
    )
    result = collect_result(run_dir, settings)
    metrics = result.to_metrics()
    assert result.ok is True
    assert metrics["error"] is None
    assert metrics["glb_note"] == "glb export failed: boom"


def test_capture_bpy_source_routes_glb_failure_to_glb_error(tmp_path):
    run_dir = RunDir(tmp_path, "run-glberr")
    src = build_capture_source(CaptureSettings(), run_dir)
    assert 'result["glb_error"] = "glb export failed:' in src


def test_hero_is_blank_flags_near_uniform():
    assert hero_is_blank(
        {"mean": 0.0, "stddev": 0.0, "min": 0.0, "max": 0.0}) is True
    assert hero_is_blank(
        {"mean": 1.0, "stddev": 0.002, "min": 0.99, "max": 1.0}) is True


def test_hero_is_blank_passes_varied_frame():
    assert hero_is_blank(
        {"mean": 0.4, "stddev": 0.22, "min": 0.02, "max": 0.98}) is False


def test_hero_is_blank_null_safe():
    assert hero_is_blank(None) is False
    assert hero_is_blank({}) is False
    assert hero_is_blank({"mean": 0.5}) is False


def test_collect_result_records_hero_blank_non_fatally(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None,
         "hero_stats": {"mean": 0.0, "stddev": 0.0,
                        "min": 0.0, "max": 0.0}},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    result = collect_result(run_dir, settings)
    metrics = result.to_metrics()
    assert result.ok is True
    assert metrics["error"] is None
    assert metrics["hero_blank"] is True
    assert metrics["hero_stats"]["stddev"] == 0.0
    assert "uniform" in (metrics["hero_note"] or "").lower()


def test_collect_result_hero_stats_absent_is_null(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    metrics = collect_result(run_dir, settings).to_metrics()
    assert metrics["hero_stats"] is None
    assert metrics["hero_blank"] is None
    assert metrics["hero_note"] is None


def test_capture_bpy_source_defines_hero_pixel_stats(tmp_path):
    run_dir = RunDir(tmp_path, "run-herostats")
    src = build_capture_source(CaptureSettings(), run_dir)
    assert "def _hero_pixel_stats(" in src
    assert '"hero_stats"' in src


def test_collect_result_records_missing_files(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None,
         "missing_files": ["//textures/wood.png", "//lib/props.blend"]},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    result = collect_result(run_dir, settings)
    assert result.ok is True
    assert result.to_metrics()["missing_files"] == [
        "//textures/wood.png", "//lib/props.blend"]


def test_collect_result_missing_files_absent_is_empty(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    assert collect_result(
        run_dir, settings).to_metrics()["missing_files"] == []


def test_collect_result_ignores_malformed_missing_files_value(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None,
         "missing_files": "//not-a-list.png"},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    assert collect_result(
        run_dir, settings).to_metrics()["missing_files"] == []


def test_capture_bpy_source_defines_missing_external_files(tmp_path):
    run_dir = RunDir(tmp_path, "run-missing")
    src = build_capture_source(CaptureSettings(), run_dir)
    assert "def _missing_external_files(" in src
    assert '"missing_files"' in src
    assert '"TILED"' in src
    assert "packed_files" in src


def test_collect_result_merges_scene_stats_and_file_sizes(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None,
         "scene_stats": {"objects": 7, "meshes": 5, "polys": 1280,
                         "materials": 3, "images": 2}},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    (run_dir.path / "scene.blend").write_bytes(b"BLENDER" * 100)
    stats = collect_result(run_dir, settings).to_metrics()["scene_stats"]
    assert stats["objects"] == 7
    assert stats["meshes"] == 5
    assert stats["polys"] == 1280
    assert stats["materials"] == 3
    assert stats["images"] == 2
    assert stats["blend_bytes"] == 700
    assert stats["glb_bytes"] == 1


def test_collect_result_scene_stats_absent_still_reports_sizes(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    stats = collect_result(run_dir, settings).to_metrics()["scene_stats"]
    assert stats["objects"] is None
    assert stats["glb_bytes"] == 1
    assert stats["blend_bytes"] is None


def test_collect_result_scene_stats_malformed_counts_are_ignored(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None, "scene_stats": "bad"},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    stats = collect_result(run_dir, settings).to_metrics()["scene_stats"]
    assert stats["objects"] is None
    assert stats["glb_bytes"] == 1


def test_capture_bpy_source_defines_scene_stats(tmp_path):
    run_dir = RunDir(tmp_path, "run-stats")
    src = build_capture_source(CaptureSettings(), run_dir)
    assert "def _scene_stats(" in src
    assert '"scene_stats"' in src


def test_collect_result_reads_denoiser(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None,
         "denoiser": "OPENIMAGEDENOISE"},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    assert collect_result(
        run_dir, settings).to_metrics()["denoiser"] == "OPENIMAGEDENOISE"


def test_collect_result_denoiser_absent_is_none(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    assert collect_result(run_dir, settings).to_metrics()["denoiser"] is None


def test_collect_result_denoiser_malformed_is_none(tmp_path):
    settings = CaptureSettings(engine="CYCLES", turntable_frames=4)
    run_dir = _seed(
        tmp_path,
        {"camera": "model", "error": None, "denoiser": {"bad": True}},
        ["renders/hero.png", "renders/turn_00.png", "renders/turn_01.png",
         "renders/turn_02.png", "renders/turn_03.png", "scene.glb"],
    )
    assert collect_result(run_dir, settings).to_metrics()["denoiser"] is None


def test_capture_bpy_source_records_denoiser(tmp_path):
    run_dir = RunDir(tmp_path, "run-denoiser")
    src = build_capture_source(CaptureSettings(), run_dir)
    assert '"denoiser"' in src
    assert "scene.cycles.denoiser" in src


def test_build_capture_source_injects_neutral_flag(tmp_path):
    run_dir = RunDir(tmp_path, "run-neutral-source")
    source = build_capture_source(CaptureSettings(), run_dir, neutral_capture=True)
    assert "'neutral_capture': True" in source
    default_source = build_capture_source(CaptureSettings(), run_dir)
    assert "'neutral_capture': False" in default_source


def test_collect_result_reads_neutral_from_sidecar(tmp_path):
    settings = CaptureSettings(turntable_frames=4)
    run_dir = RunDir(tmp_path, "run-neutral-result")
    renders = run_dir.path / "renders"
    (renders / "hero.png").write_bytes(b"PNG")
    for index in range(4):
        (renders / f"turn_{index:02d}.png").write_bytes(b"PNG")
    (run_dir.path / "scene.glb").write_bytes(b"glTF")
    (run_dir.path / "lighting.json").write_text("{}", encoding="utf-8")
    (renders / "capture_result.json").write_text(
        json.dumps({"camera": "fallback", "neutral_capture": True, "error": None}),
        encoding="utf-8",
    )
    result = collect_result(run_dir, settings)
    assert result.neutral_capture is True
    assert result.to_metrics()["neutral_capture"] is True
