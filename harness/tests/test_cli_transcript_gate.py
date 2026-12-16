import json
from pathlib import Path

from blenderbench import cli

# A fake with the real shape. Never put a live key in a test.
FAKE_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef0123"

REPO = r"C:\Users\exampleuser\Files\Projects\Blender-Bench"
HOME = r"C:\Users\exampleuser"


def _run_dir(tmp_path: Path, name: str, lines: list[str]) -> Path:
    d = tmp_path / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "transcript.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    (d / "metrics.json").write_text('{"status":"ok"}', encoding="utf-8")
    return d


def _sanitize(tmp_path: Path) -> int:
    return cli.main(["sanitize-transcripts", str(tmp_path),
                     "--repo-root", REPO, "--home", HOME])


def _audit(tmp_path: Path, *flags: str) -> int:
    return cli.main(["audit-transcripts", str(tmp_path), *flags])


# --- sanitize ----------------------------------------------------------------

def test_sanitize_normalizes_paths_in_place(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    d = _run_dir(tmp_path, "run-a", [
        r'{"err": "C:\\Users\\exampleuser\\Files\\Projects\\Blender-Bench\\x.blend"}',
        '{"p": "C:/Users/exampleuser/Desktop/n.txt"}',
    ])
    assert _sanitize(tmp_path) == 0
    out = (d / "transcript.jsonl").read_text(encoding="utf-8")
    assert "exampleuser" not in out
    assert "<repo>" in out and "<home>" in out


def test_sanitize_is_idempotent(tmp_path):
    d = _run_dir(tmp_path, "run-a", [
        r'{"err": "C:\\Users\\exampleuser\\Files\\Projects\\Blender-Bench\\x.blend"}',
    ])
    assert _sanitize(tmp_path) == 0
    once = (d / "transcript.jsonl").read_text(encoding="utf-8")
    assert _sanitize(tmp_path) == 0
    assert (d / "transcript.jsonl").read_text(encoding="utf-8") == once


def test_sanitize_leaves_clean_transcript_byte_identical(tmp_path):
    d = _run_dir(tmp_path, "run-a", ['{"type": "assistant", "content": "hi"}'])
    before = (d / "transcript.jsonl").read_bytes()
    assert _sanitize(tmp_path) == 0
    assert (d / "transcript.jsonl").read_bytes() == before
    assert not list(d.glob("*.tmp"))


def test_sanitize_missing_transcript_is_a_no_op(tmp_path):
    (tmp_path / "run-a").mkdir()
    assert _sanitize(tmp_path) == 0


def test_sanitize_rejects_missing_dir(tmp_path):
    assert _sanitize(tmp_path / "nope") == 2


# --- audit: read-only --------------------------------------------------------

def test_audit_clean_transcript_exits_0_and_touches_nothing(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    d = _run_dir(tmp_path, "run-a", ['{"type": "assistant", "content": "hi"}'])
    before = (d / "transcript.jsonl").read_bytes()
    assert _audit(tmp_path) == 0
    assert (d / "transcript.jsonl").read_bytes() == before
    assert not (d / "transcript.withheld").exists()


def test_audit_is_read_only_by_default_and_exits_1(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    d = _run_dir(tmp_path, "run-a", [f'{{"k": "{FAKE_KEY}"}}'])
    assert _audit(tmp_path) == 1
    # read-only: the offending file survives, no marker is written
    assert (d / "transcript.jsonl").exists()
    assert not (d / "transcript.withheld").exists()


def test_audit_detects_a_known_env_value(tmp_path, monkeypatch):
    secret = "totally-opaque-value-with-no-known-shape"
    monkeypatch.setenv("SOME_API_KEY", secret)
    _run_dir(tmp_path, "run-a", [f'{{"body": "{secret}"}}'])
    assert _audit(tmp_path) == 1


def test_audit_never_prints_the_raw_secret(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SOME_API_KEY", FAKE_KEY)
    _run_dir(tmp_path, "run-a", [f'{{"k": "{FAKE_KEY}"}}'])
    _audit(tmp_path, "--quarantine")
    captured = capsys.readouterr()
    assert FAKE_KEY not in captured.out
    assert FAKE_KEY not in captured.err


def test_audit_reports_the_line_number(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _run_dir(tmp_path, "run-a", ['{"a": 1}', '{"b": 2}', f'{{"k": "{FAKE_KEY}"}}'])
    _audit(tmp_path)
    assert "line 3" in capsys.readouterr().out


def test_audit_rejects_missing_dir(tmp_path):
    assert _audit(tmp_path / "nope") == 2


# --- audit: --quarantine -----------------------------------------------------

def test_quarantine_withholds_the_transcript_and_exits_0(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    d = _run_dir(tmp_path, "run-a", ['{"a": 1}', f'{{"k": "{FAKE_KEY}"}}'])
    assert _audit(tmp_path, "--quarantine") == 0

    assert not (d / "transcript.jsonl").exists()
    marker = json.loads((d / "transcript.withheld").read_text(encoding="utf-8"))
    assert marker["reason"] == "secret-scan"
    assert marker["pattern"] == "openrouter-key"
    assert marker["line"] == 2
    assert FAKE_KEY not in marker["excerpt"]
    assert set(marker) == {"reason", "pattern", "line", "excerpt"}

    # the run's other artifacts still ship
    assert (d / "metrics.json").exists()


def test_quarantine_spares_clean_runs(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    dirty = _run_dir(tmp_path, "run-dirty", [f'{{"k": "{FAKE_KEY}"}}'])
    clean = _run_dir(tmp_path, "run-clean", ['{"type": "assistant"}'])
    assert _audit(tmp_path, "--quarantine") == 0
    assert not (dirty / "transcript.jsonl").exists()
    assert (clean / "transcript.jsonl").exists()
    assert not (clean / "transcript.withheld").exists()


# --- fail closed -------------------------------------------------------------

def test_undecodable_transcript_is_quarantined(tmp_path, monkeypatch):
    """A transcript we cannot read is one we cannot vouch for."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    d = tmp_path / "run-a"
    d.mkdir()
    (d / "transcript.jsonl").write_bytes(b'{"a": "\xff\xfe\x00\x80 bad"}\n')

    assert _audit(tmp_path) == 1  # read-only: still a finding

    assert _audit(tmp_path, "--quarantine") == 0
    assert not (d / "transcript.jsonl").exists()
    marker = json.loads((d / "transcript.withheld").read_text(encoding="utf-8"))
    assert marker["reason"] == "secret-scan"
    assert marker["pattern"] == "unreadable-transcript"


def test_unreadable_transcript_is_quarantined(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    d = _run_dir(tmp_path, "run-a", ['{"type": "assistant"}'])

    real_open = Path.open

    def boom(self, *args, **kwargs):
        if self.name == "transcript.jsonl":
            raise OSError("disk on fire")
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", boom)
    findings = cli._audit_file(d / "transcript.jsonl", [])
    assert [f.pattern for f in findings] == ["unreadable-transcript"]


def test_sanitize_skips_undecodable_and_leaves_it_for_audit(tmp_path):
    d = tmp_path / "run-a"
    d.mkdir()
    d.joinpath("transcript.jsonl").write_bytes(b"\xff\xfe bad\n")
    assert _sanitize(tmp_path) == 0
    assert (d / "transcript.jsonl").exists()   # untouched
    assert not list(d.glob("*.tmp"))           # no debris
    assert _audit(tmp_path) == 1               # audit is the closed gate


# --- the gate, end to end ----------------------------------------------------

def test_sanitize_then_audit_is_the_gate(tmp_path, monkeypatch):
    """Paths get normalized; a planted key still gets caught after the rewrite."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    d = _run_dir(tmp_path, "run-a", [
        r'{"err": "C:\\Users\\exampleuser\\Files\\Projects\\Blender-Bench\\x.blend"}',
        f'{{"k": "{FAKE_KEY}"}}',
    ])
    assert _sanitize(tmp_path) == 0
    assert _audit(tmp_path, "--quarantine") == 0
    assert not (d / "transcript.jsonl").exists()
    assert (d / "transcript.withheld").exists()



# --- review M2: encrypted reasoning never ships --------------------------------

BLOB = "gAAAAABpQx" + "Zq3_w-k9" * 400


def _encrypted_lines():
    item = {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": BLOB}
    return [
        json.dumps({"type": "llm_call", "response": {"provider_content": [item]}}),
        # The same item inside a recorded wire body (JSON in a JSON string).
        json.dumps({"type": "llm_call",
                    "request": {"body": json.dumps({"input": [item]})}}),
        json.dumps({"type": "assistant", "text": "DONE"}),
    ]


def test_sanitize_strips_encrypted_reasoning_from_staged_transcripts(tmp_path):
    d = _run_dir(tmp_path, "r1", _encrypted_lines())
    before = (d / "transcript.jsonl").stat().st_size
    assert _sanitize(tmp_path) == 0
    text = (d / "transcript.jsonl").read_text(encoding="utf-8")
    assert "gAAAA" not in text
    assert text.count("stripped:encrypted-reasoning") == 2
    # Still valid JSON on every line, nested body included, and much smaller.
    lines = [json.loads(line) for line in text.splitlines()]
    nested = json.loads(lines[1]["request"]["body"])
    assert nested["input"][0]["encrypted_content"] == "stripped:encrypted-reasoning"
    assert lines[2] == {"type": "assistant", "text": "DONE"}
    assert (d / "transcript.jsonl").stat().st_size < before / 2


def test_strip_is_idempotent_and_audit_passes(tmp_path):
    d = _run_dir(tmp_path, "r1", _encrypted_lines())
    assert _sanitize(tmp_path) == 0
    once = (d / "transcript.jsonl").read_bytes()
    assert _sanitize(tmp_path) == 0
    assert (d / "transcript.jsonl").read_bytes() == once
    assert _audit(tmp_path) == 0


def test_strip_only_touches_the_staged_copy_rule():
    # The helper itself is pure; local runs never call it (only the publish
    # sanitize step does), so a run keeps its ciphertext for replay.
    from blenderbench.transcript_safety import strip_encrypted_blobs
    line = json.dumps({"encrypted_content": "not-a-fernet-token"})
    assert strip_encrypted_blobs(line) == line
