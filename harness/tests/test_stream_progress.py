# User intent: prove the run path's stream-progress file behaves — it must be
# written atomically while a streamed call is in flight and removed the instant
# the call finishes, so the console never reads a torn or stale heartbeat.
import json

from blenderbench.protocol import _stream_progress_writer


def test_writer_creates_file_with_heartbeat_fields(tmp_path):
    write = _stream_progress_writer(tmp_path)
    write({"tokens_out": 12, "tokens_estimate": 8, "chunks": 3,
           "started_at": "2026-07-17T00:00:00+00:00", "finished": False})

    target = tmp_path / "stream_progress.json"
    data = json.loads(target.read_text(encoding="utf-8"))
    assert data["tokens_out"] == 12
    assert data["tokens_estimate"] == 8
    assert data["chunks"] == 3
    assert data["started_at"] == "2026-07-17T00:00:00+00:00"
    assert data["updated_at"]  # stamped fresh on write
    # The temp file used for the atomic replace must not linger.
    assert not (tmp_path / "stream_progress.json.tmp").exists()


def test_writer_overwrites_in_place(tmp_path):
    write = _stream_progress_writer(tmp_path)
    write({"tokens_out": 1, "chunks": 1, "started_at": "s", "finished": False})
    write({"tokens_out": 99, "chunks": 5, "started_at": "s", "finished": False})

    data = json.loads((tmp_path / "stream_progress.json").read_text(encoding="utf-8"))
    assert data["tokens_out"] == 99
    assert data["chunks"] == 5


def test_finished_flush_deletes_the_file(tmp_path):
    write = _stream_progress_writer(tmp_path)
    write({"tokens_out": 4, "chunks": 2, "started_at": "s", "finished": False})
    assert (tmp_path / "stream_progress.json").exists()

    write({"tokens_out": None, "chunks": 0, "started_at": "s", "finished": True})
    assert not (tmp_path / "stream_progress.json").exists()


def test_finished_flush_is_safe_when_no_file_exists(tmp_path):
    write = _stream_progress_writer(tmp_path)
    # A call that never streamed a heartbeat still fires the finish flush.
    write({"finished": True})
    assert not (tmp_path / "stream_progress.json").exists()
