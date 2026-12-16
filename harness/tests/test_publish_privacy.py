# User intent: prove the real publish pipeline (deploy/publish-runs.sh) never ships personal data
# again — any user's paths, the runner package root, hostnames, LAN IPs and emails in transcripts,
# metrics.json, capture/splat json and PNG metadata are redacted, and what the sanitizer cannot
# fix is withheld (transcripts) or stops the publish (metrics).
import json
import os
import shutil
import struct
import subprocess
import zlib
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "deploy" / "publish-runs.sh"
BASH = shutil.which("bash")

pytestmark = pytest.mark.skipif(
    BASH is None or shutil.which("uv") is None, reason="needs bash and uv")

RUNNER_PATH = (r"C:\Users\alice\Downloads\Telegram Desktop"
               r"\blender-bench-runner-windows")
FAKE_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef0123"
# Byte forms that must not appear anywhere in the stage.
FORBIDDEN = [b"\\alice", b"/alice", b"Telegram Desktop", b"blender-bench-runner",
             b"devuser", b"192.168.", b"10.1.2.3", b"gmail.com", b"Northlab",
             b"Kestrel", FAKE_KEY.encode()]


def _png(text: str) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\x00\x00\x00")
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"tEXt", b"File\x00" + text.encode("latin-1"))
            + chunk(b"IDAT", idat) + chunk(b"IEND", b""))


def _jsonl(*events) -> str:
    return "".join(json.dumps(e) + "\n" for e in events)


def _run(src: Path, run_id: str, *, metrics: dict, transcript: str) -> Path:
    d = src / run_id
    (d / "renders").mkdir(parents=True)
    (d / "metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    (d / "transcript.jsonl").write_text(transcript, encoding="utf-8")
    return d


def _leaky_run(src: Path) -> Path:
    tool_text = json.dumps({"status": "error", "message": (
        f'Traceback (most recent call last):\n  File "{RUNNER_PATH}\\.runner\\addon'
        '\\mcp_to_blender_server.py", line 230, in _execute_code\nNameError: A\n')})
    d = _run(src, "leaky-scene__model-x__r1__20261201-000001", metrics={
        "status": "ok", "runner": "Northlab",
        "errors": [f"Cannot open file {RUNNER_PATH}\\apps\\console\\tmp\\a.blend@"],
        "capture": {"material_preview": {
            "error": r"C:\Users\devuser\Files\Projects\Blender-Bench\harness\x.py"}},
    }, transcript=_jsonl(
        {"type": "tool_call", "name": "execute_blender_code",
         "arguments": {"code": "import bpy\nM = mw@v.co\n"}},
        {"type": "tool_result", "name": "execute_blender_code", "text": tool_text},
        {"type": "assistant", "text": "I am proud of this; lan 192.168.7.21 and "
                                      "10.1.2.3, mail someone@gmail.com, see /home/alice/x"},
        {"type": "status", "status": "ok", "runner": "Northlab",
         "note": "resumed on Kestrel"},
    ))
    (d / "renders" / "hero.png").write_bytes(_png(RUNNER_PATH + r"\runs\x\hero.png"))
    (d / "renders" / "capture_result.json").write_text(json.dumps(
        {"blend": RUNNER_PATH + r"\runs\x\scene.blend"}), encoding="utf-8")
    (d / "screenshots").mkdir()
    (d / "screenshots" / "abc.png").write_bytes(_png(r"C:\Users\alice\shot.png"))
    lod = d / "splat" / "lod"
    lod.mkdir(parents=True)
    (lod / "lod-meta.json").write_text(json.dumps({"src": r"D:\Users\alice\work"}),
                                       encoding="utf-8")
    (d / "splat" / "views.json").write_text(json.dumps(
        {"scene": RUNNER_PATH + r"\runs\x\scene.blend", "host": "10.1.2.3"}),
        encoding="utf-8")
    (d / "splat" / "status.json").write_text(json.dumps(
        {"work": "C:/Users/alice/bench-splat"}), encoding="utf-8")
    return d


def _publish(src: Path, stage: Path) -> subprocess.CompletedProcess:
    env = {**os.environ, "BLENDERBENCH_REDACT_TERMS": "Kestrel"}
    # Never let a real key in the environment decide the test.
    for name in list(env):
        if "KEY" in name or "TOKEN" in name or "SECRET" in name:
            env.pop(name)
    return subprocess.run(
        [BASH, SCRIPT.as_posix(), src.as_posix(), stage.as_posix()],
        capture_output=True, text=True, env=env, timeout=600)


def _leaks(stage: Path) -> list[str]:
    out = []
    for p in stage.rglob("*"):
        if p.is_file():
            data = p.read_bytes()
            out += [f"{p.relative_to(stage)}: {f!r}" for f in FORBIDDEN if f in data]
    return out


def test_publish_redacts_every_leak_kind_and_withholds_what_it_cannot_fix(tmp_path):
    src, stage = tmp_path / "runs", tmp_path / "stage"
    _leaky_run(src)
    _run(src, "cred-scene__model-y__r1__20261201-000002", metrics={"status": "ok"},
         transcript=_jsonl({"type": "assistant", "text": f"key {FAKE_KEY}"}))
    # A personal folder the sanitizer has no rule for (not a path segment end):
    # only the looser audit sees it, so the transcript is withheld.
    _run(src, "odd-scene__model-z__r1__20261201-000003", metrics={"status": "ok"},
         transcript=_jsonl({"type": "assistant",
                            "text": r"shortcut E:\dl\Telegram Desktop.lnk"}))

    result = _publish(src, stage)
    assert result.returncode == 0, result.stdout + result.stderr
    assert _leaks(stage) == []

    leaky = stage / "leaky-scene__model-x__r1__20261201-000001"
    lines = [json.loads(line) for line in
             (leaky / "transcript.jsonl").read_text(encoding="utf-8").splitlines()]
    message = json.loads(lines[1]["text"])["message"]
    assert '"<runner>\\.runner\\addon\\mcp_to_blender_server.py"' in message
    assert lines[0]["arguments"]["code"] == "import bpy\nM = mw@v.co\n"
    assert lines[2]["text"].startswith("I am proud of this; lan <ip> and <ip>")
    assert lines[3]["runner"] == "<host>" and lines[3]["note"] == "resumed on <host>"
    metrics = json.loads((leaky / "metrics.json").read_text(encoding="utf-8"))
    assert metrics["runner"] == "<host>"
    assert metrics["errors"] == ["Cannot open file <runner>\\apps\\console\\tmp\\a.blend@"]
    assert metrics["capture"]["material_preview"]["error"] == "<repo>\\harness\\x.py"
    views = json.loads((leaky / "splat" / "views.json").read_text(encoding="utf-8"))
    assert "scene" not in views and views["host"] == "<ip>"

    cred = stage / "cred-scene__model-y__r1__20261201-000002"
    assert not (cred / "transcript.jsonl").exists()
    assert json.loads((cred / "transcript.withheld").read_text())["reason"] == "secret-scan"
    odd = stage / "odd-scene__model-z__r1__20261201-000003"
    assert not (odd / "transcript.jsonl").exists()
    marker = json.loads((odd / "transcript.withheld").read_text())
    assert marker["reason"] == "privacy-scan" and "Telegram" not in json.dumps(marker)


def test_publish_fails_when_metrics_keep_a_leak_the_sanitizer_cannot_fix(tmp_path):
    src, stage = tmp_path / "runs", tmp_path / "stage"
    _run(src, "odd-scene__model-z__r1__20261201-000003",
         metrics={"status": "ok", "note": r"see E:\dl\Telegram Desktop.lnk"},
         transcript=_jsonl({"type": "assistant", "text": "fine"}))
    result = _publish(src, stage)
    assert result.returncode != 0
    assert "audit-artifacts" in result.stdout and "personal-folder" in result.stdout
