# User intent: prove the publish sanitizer removes personal data of ANY user in every
# escaping depth (the live leak: a runner's C:\Users\<name>\Downloads\Telegram Desktop\...
# paths and hostnames in transcripts and metrics.json), while keeping model content intact.
import json
from pathlib import Path

import pytest

from blenderbench.transcript_safety import (
    Finding,
    privacy_findings,
    redact_text,
    redact_text_counted,
)

FIXTURE = (Path(__file__).resolve().parents[2] / "apps" / "web" / "lib"
           / "__fixtures__" / "redactionCases.json")
DATA = json.loads(FIXTURE.read_text(encoding="utf-8").replace("{{openrouter-key}}", "sk-or-v1-" + "0" * 40))
TERMS = DATA["terms"]


@pytest.mark.parametrize("case", DATA["cases"], ids=lambda c: c["name"])
def test_shared_fixture_case(case):
    out = redact_text(case["input"], terms=TERMS, secrets=case.get("secrets", False))
    assert out == case["expected"]
    # Idempotent, and the audit finds nothing in what the sanitizer produced.
    assert redact_text(out, terms=TERMS, secrets=case.get("secrets", False)) == out
    assert privacy_findings(out, TERMS) == []


def test_every_leak_kind_is_counted():
    text = (r"C:\Users\alice\Downloads\Telegram Desktop\blender-bench-runner-windows\x "
            r"C:\Users\devuser\Files\Projects\Blender-Bench\y 192.168.7.21 a@b.com "
            '"runner": "Northlab"')
    _out, counts = redact_text_counted(text)
    assert {"home", "runner", "repo", "ip", "email", "host"} <= set(counts)


def test_this_pcs_exact_paths_still_apply_first():
    out = redact_text(r"X:\Odd\Profile\devuser\file.txt", repo_root="", home=r"X:\Odd\Profile\devuser")
    assert out == r"<home>\file.txt"


def test_json_stays_valid_after_redacting_a_metrics_traceback():
    metrics = {"status": "error", "runner": "Northlab", "errors": [
        "Traceback:\n  File \"C:\\Users\\alice\\Downloads\\Telegram Desktop\\"
        "blender-bench-runner-windows\\harness\\x.py\", line 3"]}
    out = redact_text(json.dumps(metrics), secrets=True)
    parsed = json.loads(out)
    assert parsed["runner"] == "<host>"
    assert "<runner>" in parsed["errors"][0] and "alice" not in out


@pytest.mark.parametrize("leak,pattern", [
    (r"C:\Users\alice\x", "user-profile-path"),
    (r"C:\\\\Users\\\\alice", "user-profile-path"),
    ("/home/alice/x", "home-path"),
    (r"E:\dl\Telegram Desktop.lnk", "personal-folder"),
    ("at 192.168.7.21", "private-ip"),
    ("mail me@example.com", "email"),
    ("on Kestrel today", "hostname"),
    ('{"runner": "SomeHost"}', "hostname-field"),
    ("<home> Smith", "home-tail"),
    ("<home>ud", "home-tail"),
    ("<home>" + "\\" + "u00f6ud", "home-tail"),
    ("C:\\Users\\" + "\\" + "u0412" + "\\x", "user-profile-path"),
    ("C:%5CUsers%5Cbob", "user-profile-path"),
    (r"\\wsl$\Ubuntu\home\alice\x", "home-path"),
    (r"copy \\FILESRV\share\a", "unc-host"),
])
def test_audit_flags_leftovers_without_quoting_them(leak, pattern):
    findings = privacy_findings(leak, TERMS)
    assert [f.pattern for f in findings] == [pattern]
    for f in findings:
        assert "alice" not in f.excerpt and "Kest" not in f.excerpt
        assert f.as_marker()["reason"] == "privacy-scan"


def test_audit_is_quiet_on_ordinary_content():
    text = "proud windows home Users mw@v.co 127.0.0.1:9876 https://api.github.com/users/x"
    assert privacy_findings(text, TERMS) == []


def test_credential_marker_reason_is_unchanged():
    assert Finding(1, "openrouter-key", "x").as_marker()["reason"] == "secret-scan"


def test_binary_mode_skips_email_only():
    assert privacy_findings("x a@b.com", binary=True) == []
    assert [f.pattern for f in privacy_findings(r"x C:\Users\bob\y", binary=True)] == [
        "user-profile-path"]



# --- GLB JSON chunks and runner hostnames (cli) ---------------------------------

import struct

from blenderbench import cli


def _glb(doc: dict, binary: bytes = b"\x00\x01\x02\x03") -> bytes:
    data = json.dumps(doc).encode()
    data += b" " * (-len(data) % 4)
    total = 12 + 8 + len(data) + 8 + len(binary)
    return (struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<II", len(data), 0x4E4F534A)
            + data + struct.pack("<II", len(binary), 0x004E4942) + binary)


def test_glb_json_chunk_is_redacted_in_place_and_audited(tmp_path):
    run = tmp_path / "run-a"
    run.mkdir()
    glb = run / "scene.glb"
    glb.write_bytes(_glb({"asset": {"version": "2.0"},
                          "images": [{"uri": r"C:\Users\alice\tex\wood.png"}],
                          "nodes": [{"name": "Cube", "extras": {"src": "/home/alice/a.blend"}}]}))
    assert cli.main(["audit-artifacts", str(tmp_path)]) == 1
    assert cli.main(["sanitize-artifacts", str(tmp_path)]) == 0
    text, _size = cli._glb_json(glb)
    doc = json.loads(text)
    assert doc["images"][0]["uri"] == r"<home>\tex\wood.png"
    assert doc["nodes"][0]["extras"]["src"] == "<home>/a.blend"
    raw = glb.read_bytes()
    assert raw.endswith(b"\x00\x01\x02\x03")
    assert struct.unpack("<I", raw[8:12])[0] == len(raw)
    assert cli.main(["audit-artifacts", str(tmp_path)]) == 0


def test_unreadable_glb_fails_the_audit(tmp_path):
    (tmp_path / "run-a").mkdir()
    (tmp_path / "run-a" / "scene.glb").write_bytes(b"not a glb at all")
    assert cli.main(["audit-artifacts", str(tmp_path)]) == 1


def test_runner_hostnames_come_from_health_and_are_remembered(tmp_path, monkeypatch):
    import http.server
    import threading

    seen_tokens = []

    class Health(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            seen_tokens.append(self.headers.get("X-Blender-Bench-Token"))
            body = json.dumps({"hostname": "RUNNER-BOX7"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Health)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        reg = tmp_path / "runner-connection.json"
        reg.write_text(json.dumps({"runners": [{
            "id": "r1", "name": "lab", "token": "t0ken-value",
            "url": f"http://127.0.0.1:{server.server_port}"}]}))
        monkeypatch.setenv("BENCH_RUNNER_CONFIG_FILE", str(reg))
        monkeypatch.setenv("BLENDERBENCH_REDACT_PROBE", "1")
        monkeypatch.setattr(cli.Path, "home", lambda: tmp_path)  # no real hub.toml
        assert "RUNNER-BOX7" in cli._identity_terms()
        assert seen_tokens == ["t0ken-value"]
    finally:
        server.shutdown()
    # Offline later (and no probing): still known from the learned file.
    monkeypatch.setenv("BLENDERBENCH_REDACT_PROBE", "0")
    assert "RUNNER-BOX7" in cli._identity_terms()
    assert "t0ken-value" not in cli._hosts_file().read_text()
