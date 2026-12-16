import dataclasses
import json
from pathlib import Path

from blenderbench.blender.launcher import OneshotExec
from blenderbench.capture import CaptureSettings
from blenderbench.config import Config
from blenderbench.contestants import Contestant
from blenderbench.orbit_video import OrbitVideoResult
from blenderbench.protocol import run_once_oneshot
from blenderbench.providers.base import ModelTurn
from blenderbench.providers.fake import FakeProvider
from blenderbench.providers.openrouter import ProviderError
from blenderbench.tasks import Task

_CONTESTANT = Contestant(slug="m/oneshot", model="m", vision=False)


def _task():
    return Task(id="t", title="T", category="c", difficulty=1, capture="turntable",
                prompt="make a cube", budget_wall_clock_min=1,
                deliverable="glb")  # a GLB task: these tests cover the GLB export + bake + optimize post-steps


def _config(tmp_path):
    system = tmp_path / "_system" / "system.md"
    system.parent.mkdir(exist_ok=True)
    system.write_text(
        "id: blender-bench\ntitle: Bench\nversion: v1\n---\n"
        "You are participating in Blender-Bench.\n",
        encoding="utf-8",
    )
    return Config(
        blender_exe=Path("C:/blender.exe"), runs_root=tmp_path,
        tasks_root=tmp_path, mcp_command=["x"], tool_call_timeout_s=1,
        launch_timeout_s=1, capture=CaptureSettings(engine="BLENDER_EEVEE"))


def _cube_completion():
    return FakeProvider([ModelTurn(
        text="```python\nimport bpy\n```", tool_calls=[],
        tokens_in=5, tokens_out=6, cost_usd=0.01)])


def _seed_full_capture(out_dir: Path, camera="model"):
    renders = out_dir / "renders"
    renders.mkdir(parents=True, exist_ok=True)
    (renders / "capture_result.json").write_text(
        json.dumps({"camera": camera, "error": None,
                    "blender_version": "5.1.0"}), encoding="utf-8")
    for name in ["hero.png", "turn_00.png", "turn_01.png", "turn_02.png",
                 "turn_03.png"]:
        (renders / name).write_bytes(b"x")
    (out_dir / "scene.glb").write_bytes(b"x")
    (out_dir / "scene.blend").write_bytes(b"x")


def _metrics(run_dir: Path) -> dict:
    return json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))


async def test_ok_clean_run(tmp_path):
    def runner(exe, exec_script, script_path, out_dir, settings, timeout_s,
               log_path, control=None, **_export_kwargs):
        _seed_full_capture(Path(out_dir))
        (Path(out_dir) / "oneshot_result.json").write_text(
            json.dumps({"script_error": None, "blend_saved": True}))
        log_path.write_text("log", encoding="utf-8")
        return OneshotExec(returncode=0, timed_out=False)

    rd = await run_once_oneshot(
        _task(), _CONTESTANT, _config(tmp_path), _cube_completion(),
        rep=2, subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "ok"
    assert m["done_declared"] is True
    assert m["tool_calls"] is None and m["turns"] is None
    assert m["images_delivered"] is None
    assert m["tokens_in"] == 5 and m["cost_usd"] == 0.01
    assert m["system_prompt_version"] == "v1"
    assert m["category_system_prompt_id"] is None
    assert m["category_system_prompt_version"] is None
    assert m["harness_prompt_version"] == "oneshot-v5"
    assert m["mode"] == "oneshot"
    assert m["rep"] == 2
    assert m["harness"] == "oneshot"
    assert m["capture"]["engine"] == "BLENDER_EEVEE"    # one-shot inherits config engine
    assert m["capture"]["model_set_camera"] is True
    assert "material_preview" not in m["capture"]
    assert (rd / "script.py").read_text(encoding="utf-8") == "import bpy"
    # web-launch-020: blender_version comes up from the capture sidecar; the
    # headless one-shot path has no MCP layer, so mcp_* stay null (honest).
    assert m["blender_version"] == "5.1.0"
    assert m["mcp_addon_version"] is None
    assert m["mcp_server_version"] is None
    assert isinstance(m["started_at"], str) and isinstance(m["finished_at"], str)


async def test_script_error_competes_as_partial(tmp_path):
    def runner(exe, exec_script, script_path, out_dir, settings, timeout_s,
               log_path, control=None, **_export_kwargs):
        _seed_full_capture(Path(out_dir), camera="fallback")
        (Path(out_dir) / "oneshot_result.json").write_text(
            json.dumps({"script_error": "Traceback: boom", "blend_saved": True}))
        return OneshotExec(returncode=0, timed_out=False)

    rd = await run_once_oneshot(_task(), _CONTESTANT, _config(tmp_path),
                                _cube_completion(), subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "ok"
    assert m["done_declared"] is False
    assert any("boom" in e for e in m["errors"])


async def test_no_code_block_is_model_error(tmp_path):
    provider = FakeProvider([ModelTurn(text="I refuse", tool_calls=[],
                                       tokens_in=1, tokens_out=1)])

    def runner(*a, **k):
        raise AssertionError("subprocess must not run when there is no script")

    rd = await run_once_oneshot(_task(), _CONTESTANT, _config(tmp_path),
                                provider, subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "model_error"
    assert m["done_declared"] is False
    assert not (rd / "script.py").exists()


async def test_refusal_is_refused_and_never_executes_code(tmp_path):
    # Even a complete fenced block in a declined completion must not run.
    provider = FakeProvider([ModelTurn(
        text="```python\nimport bpy\n```\nI can't continue with this.", tool_calls=[],
        tokens_in=5, tokens_out=6, cost_usd=0.01, finish_reason="refusal")])

    def runner(*a, **k):
        raise AssertionError("a refused completion must not be executed")

    rd = await run_once_oneshot(_task(), _CONTESTANT, _config(tmp_path),
                                provider, subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "refused"
    assert m["done_declared"] is False
    assert any("refusal" in e for e in m["errors"])
    assert m["cost_usd"] == 0.01
    assert not (rd / "script.py").exists()


async def test_timeout_is_hang(tmp_path):
    def runner(exe, exec_script, script_path, out_dir, settings, timeout_s,
               log_path, control=None, **_export_kwargs):
        return OneshotExec(returncode=None, timed_out=True)

    rd = await run_once_oneshot(_task(), _CONTESTANT, _config(tmp_path),
                                _cube_completion(), subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "hang"


async def test_operator_cancel_is_cancelled(tmp_path):
    def runner(exe, exec_script, script_path, out_dir, settings, timeout_s,
               log_path, control=None, **_export_kwargs):
        return OneshotExec(returncode=None, timed_out=False, cancelled=True)

    rd = await run_once_oneshot(
        _task(), _CONTESTANT, _config(tmp_path), _cube_completion(),
        subprocess_runner=runner,
    )
    assert _metrics(rd)["status"] == "cancelled"


async def test_no_marker_is_env_error(tmp_path):
    def runner(exe, exec_script, script_path, out_dir, settings, timeout_s,
               log_path, control=None, **_export_kwargs):
        return OneshotExec(returncode=1, timed_out=False)  # crashed, no marker

    rd = await run_once_oneshot(_task(), _CONTESTANT, _config(tmp_path),
                                _cube_completion(), subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "env_error"


async def test_launch_error_is_env_error(tmp_path):
    def runner(exe, exec_script, script_path, out_dir, settings, timeout_s,
               log_path, control=None, **_export_kwargs):
        return OneshotExec(returncode=None, timed_out=False,
                           launch_error="blender.exe not found")

    rd = await run_once_oneshot(_task(), _CONTESTANT, _config(tmp_path),
                                _cube_completion(), subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "env_error"
    assert any("blender.exe not found" in e for e in m["errors"])


async def test_provider_error_is_model_error(tmp_path):
    class BoomProvider:
        async def chat(self, messages, tools):
            raise ProviderError("openrouter down")

    def runner(*a, **k):
        raise AssertionError("subprocess must not run on provider error")

    rd = await run_once_oneshot(_task(), _CONTESTANT, _config(tmp_path),
                                BoomProvider(), subprocess_runner=runner)
    m = _metrics(rd)
    assert m["status"] == "model_error"
    assert any("openrouter down" in e for e in m["errors"])


# --- Orbit-video post-processing (Task 3) ------------------------------------
#
# One-shot gets the same nested orbit metrics as agentic runs (mode parity), but
# one-shot scenes are authored-lit, so neutral_lighting is always False here.

def _ok_runner():
    def runner(exe, exec_script, script_path, out_dir, settings, timeout_s,
               log_path, control=None, **_export_kwargs):
        _seed_full_capture(Path(out_dir))
        (Path(out_dir) / "oneshot_result.json").write_text(
            json.dumps({"script_error": None, "blend_saved": True}))
        return OneshotExec(returncode=0, timed_out=False)
    return runner


async def test_orbit_attached_oneshot(tmp_path):
    seen = {}

    def orbit_gen(run_path, blender_exe, settings, *,
                  neutral_lighting=False, final_frame=None):
        seen["neutral"] = neutral_lighting
        seen["final_frame"] = final_frame
        return OrbitVideoResult(
            status="ok", run_id=run_path.name, video="renders/orbit.webm",
            report=run_path / "orbit-video.json", frames_rendered=60,
            frames_expected=60, fps=15, resolution=768, samples=16,
            camera="model-seeded")

    rd = await run_once_oneshot(
        _task(), _CONTESTANT, _config(tmp_path), _cube_completion(),
        subprocess_runner=_ok_runner(),
        orbit_generator=orbit_gen)
    m = _metrics(rd)
    assert m["status"] == "ok"
    assert m["capture"]["orbit"] == {
        "status": "ok",
        "video": "renders/orbit.webm",
        "frames_rendered": 60,
        "frames_expected": 60,
        "fps": 15,
        "resolution": 768,
        "samples": 16,
        "camera": "model-seeded",
        "report": "orbit-video.json",
    }
    assert seen["neutral"] is False
    assert seen["final_frame"] is None


async def test_orbit_oneshot_final_frame_for_animation(tmp_path):
    seen = {}

    def orbit_gen(run_path, blender_exe, settings, *,
                  neutral_lighting=False, final_frame=None):
        seen["final_frame"] = final_frame
        return OrbitVideoResult(status="ok", run_id=run_path.name,
                                video="renders/orbit.webm",
                                report=run_path / "orbit-video.json")

    task = dataclasses.replace(_task(), has_animation=True, anim_frames=48)
    await run_once_oneshot(
        task, _CONTESTANT, _config(tmp_path), _cube_completion(),
        subprocess_runner=_ok_runner(),
        orbit_generator=orbit_gen)
    assert seen["final_frame"] == 48


async def test_orbit_oneshot_exception_nonfatal(tmp_path):
    def boom_orbit(run_path, blender_exe, settings, *,
                   neutral_lighting=False, final_frame=None):
        raise RuntimeError("orbit crashed")

    rd = await run_once_oneshot(
        _task(), _CONTESTANT, _config(tmp_path), _cube_completion(),
        subprocess_runner=_ok_runner(),
        orbit_generator=boom_orbit)
    m = _metrics(rd)
    assert m["status"] == "ok"
    assert m["capture"]["orbit"] == {
        "status": "failed",
        "error": "RuntimeError: orbit crashed",
    }
    assert not any("orbit crashed" in e for e in m["errors"])


async def test_orbit_oneshot_disabled(tmp_path):
    config = _config(tmp_path)
    object.__setattr__(
        config, "capture",
        dataclasses.replace(config.capture, orbit_enabled=False))

    def must_not_orbit(*_a, **_k):
        raise AssertionError("orbit generator must not run when disabled")

    rd = await run_once_oneshot(
        _task(), _CONTESTANT, config, _cube_completion(),
        subprocess_runner=_ok_runner(),
        orbit_generator=must_not_orbit)
    m = _metrics(rd)
    assert m["status"] == "ok"
    assert m["capture"]["orbit"] == {"status": "disabled"}
