# User intent: prove the screenshot-sidecar contract that keeps published
# transcripts from ballooning (an 840 MB run) — images are stored once by
# content hash and referenced everywhere, live and via the retro-strip tool.
import base64
import hashlib
import json
from pathlib import Path

from blenderbench.artifacts import (
    MediaSidecarWriter, TranscriptWriter, strip_transcript)

URL = "https://openrouter.ai/api/v1/chat/completions"

PNG = b"\x89PNG\r\n\x1a\n-fake-but-content-addressable-bytes"
PNG_B64 = base64.b64encode(PNG).decode()
DATA_URL = f"data:image/png;base64,{PNG_B64}"
NAME = hashlib.sha256(PNG).hexdigest()[:16]
REF = f"screenshots/{NAME}.png"


def _events(path: Path) -> list[dict]:
    return [json.loads(line)
            for line in path.read_text(encoding="utf-8").splitlines()]


def test_tool_result_image_becomes_content_addressed_sidecar(tmp_path):
    media = tmp_path / "screenshots"
    tw = TranscriptWriter(tmp_path / "t.jsonl", media_dir=media)
    tw.event("tool_result", tool_call_id="1", name="shot", text="ok",
             is_error=False, has_image=True, image_b64=PNG_B64)
    tw.close()

    (event,) = _events(tmp_path / "t.jsonl")
    assert "image_b64" not in event
    assert event["has_image"] is True
    assert event["image_ref"] == REF
    assert (media / f"{NAME}.png").read_bytes() == PNG


def test_null_image_is_dropped_not_referenced(tmp_path):
    tw = TranscriptWriter(tmp_path / "t.jsonl", media_dir=tmp_path / "screenshots")
    tw.event("tool_result", tool_call_id="1", name="run", text="done",
             is_error=False, has_image=False, image_b64=None)
    tw.close()
    (event,) = _events(tmp_path / "t.jsonl")
    assert "image_b64" not in event
    assert "image_ref" not in event
    assert event["has_image"] is False
    assert not (tmp_path / "screenshots").exists()  # nothing to store


def test_same_image_twice_writes_one_file(tmp_path):
    media = tmp_path / "screenshots"
    tw = TranscriptWriter(tmp_path / "t.jsonl", media_dir=media)
    for i in ("1", "2"):
        tw.event("tool_result", tool_call_id=i, name="shot", text="ok",
                 is_error=False, has_image=True, image_b64=PNG_B64)
    tw.close()

    first, second = _events(tmp_path / "t.jsonl")
    assert first["image_ref"] == second["image_ref"] == REF
    assert [p.name for p in media.iterdir()] == [f"{NAME}.png"]


def test_llm_call_message_data_url_becomes_marker(tmp_path):
    media = tmp_path / "screenshots"
    tw = TranscriptWriter(tmp_path / "t.jsonl", media_dir=media)
    tw.event("llm_call", call_index=1, request={"messages": [
        {"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": DATA_URL}}]}]})
    tw.close()

    (event,) = _events(tmp_path / "t.jsonl")
    url = event["request"]["messages"][0]["content"][0]["image_url"]["url"]
    assert url == f"bb-image:{REF}"
    assert (media / f"{NAME}.png").read_bytes() == PNG


def test_backward_compatible_without_media_dir_keeps_inline(tmp_path):
    tw = TranscriptWriter(tmp_path / "t.jsonl")  # no media_dir
    tw.event("tool_result", tool_call_id="1", name="shot", text="ok",
             is_error=False, has_image=True, image_b64=PNG_B64)
    tw.close()
    (event,) = _events(tmp_path / "t.jsonl")
    assert event["image_b64"] == PNG_B64
    assert "image_ref" not in event
    assert not (tmp_path / "screenshots").exists()


# --- The wire-attempt body: body_base64 -> body_sha256, data URLs -> markers ---

def _wire_body() -> str:
    return json.dumps({"model": "m", "messages": [
        {"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": DATA_URL}}]}]})


def test_body_base64_becomes_sha256_of_original_bytes(tmp_path):
    body = _wire_body()
    record = {"provider": "openrouter", "request": {
        "method": "POST", "url": URL, "headers": {},
        "body": body,
        "body_base64": base64.b64encode(body.encode("utf-8")).decode("ascii"),
    }}
    out = MediaSidecarWriter(tmp_path / "screenshots").transform(record)

    req = out["request"]
    assert "body_base64" not in req
    assert req["body_sha256"] == hashlib.sha256(body.encode("utf-8")).hexdigest()
    # The body TEXT still parses, with the data URL swapped for the marker.
    assert json.loads(req["body"])["messages"][0]["content"][0][
        "image_url"]["url"] == f"bb-image:{REF}"
    assert (tmp_path / "screenshots" / f"{NAME}.png").read_bytes() == PNG


# --- Retro-strip: rewrite existing transcripts in place ---

def _old_format_transcript(run_dir: Path) -> None:
    run_dir.mkdir(parents=True, exist_ok=True)
    body = _wire_body()
    lines = [
        {"type": "system_prompt", "text": "be a bot"},
        {"type": "tool_result", "tool_call_id": "1", "name": "shot",
         "text": "ok", "is_error": False, "has_image": True,
         "image_b64": PNG_B64},
        {"type": "llm_call", "call_index": 2,
         "request": {"messages": [{"role": "user", "content": [
             {"type": "image_url", "image_url": {"url": DATA_URL}}]}]},
         "provider_attempts": [{"provider": "openrouter", "attempt": 1,
             "request": {"method": "POST", "url": URL, "headers": {},
                         "body": body,
                         "body_base64": base64.b64encode(
                             body.encode("utf-8")).decode("ascii")}}]},
    ]
    (run_dir / "transcript.jsonl").write_text(
        "".join(json.dumps(line) + "\n" for line in lines), encoding="utf-8")


def test_strip_transcript_extracts_and_shrinks(tmp_path):
    run_dir = tmp_path / "run-1"
    _old_format_transcript(run_dir)

    before, after = strip_transcript(run_dir)
    assert after < before

    events = _events(run_dir / "transcript.jsonl")
    tool_result = next(e for e in events if e["type"] == "tool_result")
    assert "image_b64" not in tool_result
    assert tool_result["image_ref"] == REF

    llm = next(e for e in events if e["type"] == "llm_call")
    assert llm["request"]["messages"][0]["content"][0][
        "image_url"]["url"] == f"bb-image:{REF}"
    attempt = llm["provider_attempts"][0]["request"]
    assert "body_base64" not in attempt
    assert attempt["body_sha256"] == hashlib.sha256(
        _wire_body().encode("utf-8")).hexdigest()

    # One physical sidecar for all four appearances of the image.
    assert [p.name for p in (run_dir / "screenshots").iterdir()] == [f"{NAME}.png"]
    # No base64 blob of the image survives anywhere in the file.
    assert PNG_B64 not in (run_dir / "transcript.jsonl").read_text(encoding="utf-8")


def test_strip_transcript_is_idempotent(tmp_path):
    run_dir = tmp_path / "run-1"
    _old_format_transcript(run_dir)
    strip_transcript(run_dir)
    once = (run_dir / "transcript.jsonl").read_bytes()
    files_once = sorted(p.name for p in (run_dir / "screenshots").iterdir())

    before, after = strip_transcript(run_dir)
    assert before == after
    assert (run_dir / "transcript.jsonl").read_bytes() == once
    assert sorted(p.name for p in (run_dir / "screenshots").iterdir()) == files_once


def test_strip_transcript_passthrough_when_no_media(tmp_path):
    run_dir = tmp_path / "run-1"
    run_dir.mkdir()
    lines = [
        {"type": "system_prompt", "text": "be a bot"},
        {"type": "user", "text": "make a cube"},
        {"type": "assistant", "text": "DONE", "tool_calls": []},
    ]
    original = "".join(json.dumps(line) + "\n" for line in lines)
    (run_dir / "transcript.jsonl").write_text(original, encoding="utf-8")

    before, after = strip_transcript(run_dir)
    assert before == after
    assert (run_dir / "transcript.jsonl").read_text(encoding="utf-8") == original
    assert not (run_dir / "screenshots").exists()
