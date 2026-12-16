from pathlib import Path
from blenderbench.config import load_config


def test_load_config_resolves_paths_relative_to_file(tmp_path: Path):
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        'blender_exe = "C:/Blender/blender.exe"\n'
        'runs_root = "../runs"\n'
        'tasks_root = "../tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 60\n'
        'launch_timeout_s = 30\n'
    )
    cfg = load_config(cfg_file)
    assert cfg.blender_exe == Path("C:/Blender/blender.exe")
    assert cfg.runs_root == (tmp_path / ".." / "runs").resolve()
    assert cfg.tasks_root == (tmp_path / ".." / "tasks").resolve()
    assert cfg.mcp_command == ["uvx", "blender-mcp"]
    assert cfg.tool_call_timeout_s == 60
    assert cfg.launch_timeout_s == 30


def test_load_config_capture_defaults_when_table_absent(tmp_path: Path):
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        'blender_exe = "C:/Blender/blender.exe"\n'
        'runs_root = "../runs"\n'
        'tasks_root = "../tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 60\n'
        'launch_timeout_s = 30\n'
    )
    cfg = load_config(cfg_file)
    assert cfg.capture.engine == "CYCLES"
    assert cfg.capture.resolution == 1536
    assert cfg.capture.device == "GPU"
    assert cfg.capture.compute_backend == "AUTO"
    assert cfg.capture.turntable_frames == 4


def test_load_config_reads_capture_table(tmp_path: Path):
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        'blender_exe = "C:/Blender/blender.exe"\n'
        'runs_root = "../runs"\n'
        'tasks_root = "../tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 60\n'
        'launch_timeout_s = 30\n'
        '[capture]\n'
        'resolution = 512\n'
    )
    cfg = load_config(cfg_file)
    assert cfg.capture.resolution == 512
    assert cfg.capture.samples == 64   # default preserved


def test_load_config_orbit_defaults_when_table_absent(tmp_path: Path):
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        'blender_exe = "C:/Blender/blender.exe"\n'
        'runs_root = "../runs"\n'
        'tasks_root = "../tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 60\n'
        'launch_timeout_s = 30\n'
    )
    cfg = load_config(cfg_file)
    assert cfg.capture.orbit_enabled is True
    assert cfg.capture.orbit_frames == 60
    assert cfg.capture.orbit_fps == 15
    assert cfg.capture.orbit_resolution == 768
    assert cfg.capture.orbit_samples == 16
    assert cfg.capture.orbit_margin == 1.20
    assert cfg.capture.orbit_timeout_s == 600


def test_load_config_reads_orbit_overrides(tmp_path: Path):
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        'blender_exe = "C:/Blender/blender.exe"\n'
        'runs_root = "../runs"\n'
        'tasks_root = "../tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 60\n'
        'launch_timeout_s = 30\n'
        '[capture]\n'
        'orbit_enabled = false\n'
        'orbit_frames = 120\n'
        'orbit_margin = 1.5\n'
    )
    cfg = load_config(cfg_file)
    assert cfg.capture.orbit_enabled is False
    assert cfg.capture.orbit_frames == 120
    assert cfg.capture.orbit_margin == 1.5
    assert cfg.capture.orbit_fps == 15   # default preserved


def _write_base(tmp_path: Path) -> Path:
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        'blender_exe = "C:/Blender/blender.exe"\n'
        'runs_root = "../runs"\n'
        'tasks_root = "../tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 60\n'
        'launch_timeout_s = 30\n'
        '[capture]\n'
        'resolution = 1536\n'
        'samples = 64\n'
    )
    return cfg_file


def test_local_override_replaces_scalar_and_list(tmp_path: Path):
    cfg_file = _write_base(tmp_path)
    (tmp_path / "config.local.toml").write_text(
        'blender_exe = "D:/Other/blender.exe"\n'
        'mcp_command = ["C:/local/blender-mcp.exe"]\n'
    )
    cfg = load_config(cfg_file)
    assert cfg.blender_exe == Path("D:/Other/blender.exe")
    assert cfg.mcp_command == ["C:/local/blender-mcp.exe"]
    assert cfg.tool_call_timeout_s == 60  # untouched key survives


def test_local_override_merges_capture_table_key_wise(tmp_path: Path):
    cfg_file = _write_base(tmp_path)
    (tmp_path / "config.local.toml").write_text('[capture]\nresolution = 512\n')
    cfg = load_config(cfg_file)
    assert cfg.capture.resolution == 512
    assert cfg.capture.samples == 64  # sibling key not dropped by the overlay


def test_absent_local_override_is_a_no_op(tmp_path: Path):
    cfg = load_config(_write_base(tmp_path))
    assert cfg.mcp_command == ["uvx", "blender-mcp"]


def test_load_config_video_max_frames(tmp_path: Path):
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(
        'blender_exe = "C:/Blender/blender.exe"\n'
        'runs_root = "../runs"\n'
        'tasks_root = "../tasks"\n'
        'mcp_command = ["uvx", "blender-mcp"]\n'
        'tool_call_timeout_s = 60\n'
        'launch_timeout_s = 30\n'
        '[capture]\n'
        'video_max_frames = 90\n'
    )
    cfg = load_config(cfg_file)
    assert cfg.capture.video_max_frames == 90


_BASE_CFG = (
    'blender_exe = "C:/Blender/blender.exe"\n'
    'runs_root = "../runs"\n'
    'tasks_root = "../tasks"\n'
    'mcp_command = ["uvx", "blender-mcp"]\n'
    'tool_call_timeout_s = 60\n'
    'launch_timeout_s = 30\n'
)


def test_splat_defaults_when_table_absent_and_reads_overrides(tmp_path: Path):
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(_BASE_CFG)
    from blenderbench.config import SplatSettings
    assert load_config(cfg_file).splat == SplatSettings()
    cfg_file.write_text(_BASE_CFG + '[splat]\nplanner = "importance"\nviews = 120\ngrowth_stop_iter = 9000\n')
    s = load_config(cfg_file).splat
    # named keys win; every other key keeps the fallback
    assert s.planner == "importance" and s.views == 120 and s.growth_stop_iter == 9000
    assert s.steps == SplatSettings().steps and s.samples == SplatSettings().samples


def test_splat_table_rejects_unknown_keys_and_bad_planner(tmp_path: Path):
    import pytest
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(_BASE_CFG + '[splat]\nviewz = 1\n')
    with pytest.raises(ValueError, match="unknown"):
        load_config(cfg_file)
    cfg_file.write_text(_BASE_CFG + '[splat]\nplanner = "magic"\n')
    with pytest.raises(ValueError, match="planner"):
        load_config(cfg_file)


def test_committed_config_splat_section_matches_the_fallback():
    from blenderbench.config import SplatSettings
    committed = load_config(Path(__file__).resolve().parents[1] / "config.toml").splat
    assert committed == SplatSettings()


def test_turnaround_ring_keys_are_read_and_validated(tmp_path: Path):
    import pytest
    from blenderbench.config import SplatSettings
    cfg_file = tmp_path / "config.toml"
    cfg_file.write_text(_BASE_CFG + "[splat]\nturnaround_ring = false\nring_share = 0.2\n")
    s = load_config(cfg_file).splat
    assert (s.turnaround_ring, s.ring_share, s.ring_param) == (False, 0.2, 0.0)
    assert SplatSettings().ring_param == 0.3
    for bad in ("ring_share = 0.7", "ring_share = -0.1", 'turnaround_ring = "yes"', "hero_budget = 0.7\nring_share = 0.3"):
        cfg_file.write_text(_BASE_CFG + "[splat]\n" + bad + "\n")
        with pytest.raises(ValueError):
            load_config(cfg_file)
