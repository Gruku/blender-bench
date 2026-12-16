# User intent: the .mp4 twin of each playback video (encoder args, from-frames encode, the idempotent backfill) is
# covered without Blender; real-ffmpeg tests skip where ffmpeg is absent.
import os
import shutil
import struct
import subprocess
import zlib
from pathlib import Path

import pytest

from blenderbench import capture as cap
from blenderbench.capture import encode_mp4, encode_webm, mp4_encode_args, transcode_webm_to_mp4
from blenderbench.video_mp4 import backfill_mp4, needs_mp4

HAS_FFMPEG = shutil.which("ffmpeg") is not None
needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not on PATH")


def _write_png(path, w=8, h=6, color=(128, 96, 64)):
    raw = b"".join(b"\x00" + bytes(color) * w for _ in range(h))

    def chunk(typ, data):
        body = typ + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def _frames(d: Path, n=6):
    d.mkdir(parents=True, exist_ok=True)
    for i in range(1, n + 1):
        _write_png(d / f"frame_{i:04d}.png")
    return d


def _probe(path: Path) -> str:
    ffprobe = shutil.which("ffprobe")
    out = subprocess.run([ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=codec_name,pix_fmt", "-of", "csv=p=0", str(path)],
                         capture_output=True, text=True)
    return out.stdout.strip()


def test_mp4_encode_args_are_h264_yuv420p_faststart_even():
    cmd = mp4_encode_args("ffmpeg", ["-i", "in.webm"], Path("out.mp4"))
    assert cmd[:4] == ["ffmpeg", "-y", "-i", "in.webm"]
    assert cmd[cmd.index("-c:v") + 1] == "libx264"
    assert cmd[cmd.index("-pix_fmt") + 1] == "yuv420p"
    assert cmd[cmd.index("-crf") + 1] == "20"
    assert cmd[cmd.index("-movflags") + 1] == "+faststart"
    assert "trunc(iw/2)*2" in cmd[cmd.index("-vf") + 1] and "trunc(ih/2)*2" in cmd[cmd.index("-vf") + 1]
    assert cmd[-1] == "out.mp4"


def test_encode_mp4_missing_ffmpeg(tmp_path, monkeypatch):
    monkeypatch.setattr(shutil, "which", lambda _: None)
    assert "ffmpeg" in encode_mp4(tmp_path, tmp_path / "a.mp4", 24).lower()


def test_failed_encode_keeps_previous_mp4_and_leaves_no_temp(tmp_path):
    out = tmp_path / "animation.mp4"
    out.write_bytes(b"previous")
    if HAS_FFMPEG:  # no frames -> ffmpeg fails
        assert encode_mp4(tmp_path / "none", out, 24) is not None
    assert out.read_bytes() == b"previous"
    assert not (tmp_path / "animation.tmp.mp4").exists()


@needs_ffmpeg
def test_encode_mp4_from_frames_with_odd_size_is_yuv420p_h264(tmp_path):
    frames = tmp_path / "anim"
    for i in range(1, 7):
        frames.mkdir(exist_ok=True)
        _write_png(frames / f"frame_{i:04d}.png", w=9, h=7)  # odd: the even-dimension filter must handle it
    out = tmp_path / "animation.mp4"
    assert encode_mp4(frames, out, 24) is None
    assert out.stat().st_size > 0 and not (tmp_path / "animation.tmp.mp4").exists()
    if shutil.which("ffprobe"):
        assert _probe(out) == "h264,yuv420p"


def _run_with_webm(runs: Path, rid: str, names=("animation", "orbit")):
    run = runs / rid
    (run / "renders").mkdir(parents=True)
    (run / "metrics.json").write_text("{}")
    if HAS_FFMPEG:
        frames = _frames(run / "f")
        for n in names:
            assert encode_webm(frames, run / "renders" / f"{n}.webm", 24) is None
        shutil.rmtree(frames)
    return run


@needs_ffmpeg
def test_backfill_makes_missing_mp4_then_is_idempotent(tmp_path):
    runs = tmp_path / "runs"
    run = _run_with_webm(runs, "a__m__raw__r1__20260101-000000")
    rep = backfill_mp4(runs, None)
    assert sorted(rep.made) == sorted(f"{run.name}/renders/{n}.mp4" for n in ("animation", "orbit"))
    assert not rep.failed and not rep.up_to_date
    stamp = (run / "renders" / "animation.mp4").stat().st_mtime_ns
    again = backfill_mp4(runs, None)
    assert again.made == [] and len(again.up_to_date) == 2
    assert (run / "renders" / "animation.mp4").stat().st_mtime_ns == stamp


@needs_ffmpeg
def test_freshness_ignores_mtimes_and_force_redoes(tmp_path):
    runs = tmp_path / "runs"
    a = _run_with_webm(runs, "a__m__raw__r1__20260101-000000", names=("orbit",))
    b = _run_with_webm(runs, "b__m__raw__r1__20260101-000000", names=("orbit",))
    assert backfill_mp4(runs, [a.name]).made == [f"{a.name}/renders/orbit.mp4"]
    assert not (b / "renders" / "orbit.mp4").exists()
    mp4 = a / "renders" / "orbit.mp4"
    os.utime(mp4, (1, 1))  # sync does not keep mtimes: an old-looking twin is still current
    assert not needs_mp4(mp4)
    again = backfill_mp4(runs, [a.name])
    assert again.made == [] and again.up_to_date == [f"{a.name}/renders/orbit.mp4"]
    assert mp4.stat().st_mtime < 100  # untouched
    assert backfill_mp4(runs, [a.name], force=True).made == [f"{a.name}/renders/orbit.mp4"]


def test_needs_mp4_when_missing_or_empty(tmp_path):
    mp4 = tmp_path / "orbit.mp4"
    assert needs_mp4(mp4)
    mp4.write_bytes(b"")
    assert needs_mp4(mp4)
    mp4.write_bytes(b"x")
    assert not needs_mp4(mp4)


def _synced_run(runs: Path, rid: str, runner="renderbox-hub") -> Path:
    run = runs / rid
    (run / "renders").mkdir(parents=True)
    (run / "metrics.json").write_text("{}")
    (run / "renders" / "orbit.webm").write_bytes(b"webm")
    (runs / ".sync").mkdir(exist_ok=True)
    (runs / ".sync" / f"{rid}.json").write_text(f'{{"runner_id": "{runner}"}}')
    return run


def test_runs_pulled_by_sync_are_skipped_and_named(tmp_path):
    runs = tmp_path / "runs"
    run = _synced_run(runs, "a__m__raw__r1__20260101-000000")
    rep = backfill_mp4(runs, None)
    assert rep.skipped_synced == [(run.name, "renderbox-hub")]
    assert rep.made == [] and rep.runs == 0
    assert not (run / "renders" / "orbit.mp4").exists()


def test_force_synced_allows_a_pulled_run(tmp_path):
    runs = tmp_path / "runs"
    run = _synced_run(runs, "a__m__raw__r1__20260101-000000")
    rep = backfill_mp4(runs, None, dry_run=True, force_synced=True)
    assert rep.made == [f"{run.name}/renders/orbit.mp4"] and rep.skipped_synced == []


def test_unknown_and_archived_ids_are_problems(tmp_path):
    runs = tmp_path / "runs"
    arch = runs / "_archive" / "old__m__raw__r1__20260101-000000"
    arch.mkdir(parents=True)
    (arch / "metrics.json").write_text("{}")
    (runs / "x").mkdir(exist_ok=True)
    rep = backfill_mp4(runs, ["nope", arch.name])
    assert dict(rep.problems) == {"nope": "not found", arch.name: "archived, pass --include-archive"}
    assert backfill_mp4(runs, [arch.name], include_archive=True).problems == []


def test_backfill_dry_run_writes_nothing_and_counts_runs_without_video(tmp_path):
    runs = tmp_path / "runs"
    run = runs / "a__m__raw__r1__20260101-000000"
    (run / "renders").mkdir(parents=True)
    (run / "metrics.json").write_text("{}")
    (run / "renders" / "animation.webm").write_bytes(b"webm")
    still = runs / "s__m__raw__r1__20260101-000000"
    still.mkdir()
    (still / "metrics.json").write_text("{}")
    rep = backfill_mp4(runs, None, dry_run=True)
    assert rep.made == [f"{run.name}/renders/animation.mp4"]
    assert rep.runs == 2 and rep.runs_without_video == 1
    assert not (run / "renders" / "animation.mp4").exists()


def test_cli_prints_skips_and_exits_nonzero_for_unknown_ids(tmp_path, capsys):
    from blenderbench import cli
    runs = tmp_path / "runs"
    synced = _synced_run(runs, "a__m__raw__r1__20260101-000000", runner="renderbox-hub")
    cfg = Path(__file__).resolve().parent.parent / "config.toml"
    assert cli.main(["video-mp4", "--all", "--runs-dir", str(runs), "--dry-run", "--config", str(cfg)]) == 0
    out = capsys.readouterr().out
    assert "skipped %s: owned by runner renderbox-hub, run the backfill there" % synced.name in out
    assert cli.main(["video-mp4", "nope", "--runs-dir", str(runs), "--config", str(cfg)]) == 1
    assert "nope: not found" in capsys.readouterr().err


def test_backfill_reports_a_failed_transcode(tmp_path, monkeypatch):
    runs = tmp_path / "runs"
    run = runs / "a__m__raw__r1__20260101-000000"
    (run / "renders").mkdir(parents=True)
    (run / "metrics.json").write_text("{}")
    (run / "renders" / "orbit.webm").write_bytes(b"not a video")
    monkeypatch.setattr("blenderbench.video_mp4.transcode_webm_to_mp4", lambda w, m: "boom")
    rep = backfill_mp4(runs, None)
    assert rep.failed == [(f"{run.name}/renders/orbit.mp4", "boom")] and rep.made == []
