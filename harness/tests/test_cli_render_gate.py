import struct
import zlib
from pathlib import Path

from blenderbench import cli
from blenderbench.render_safety import PNG_MAGIC

# A fake with the real shape. Never put a live key in a test.
FAKE_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef0123"

REPO = r"C:\Users\exampleuser\Files\Projects\Blender-Bench"
HOME = r"C:\Users\exampleuser"

# The exact leak observed on the live site.
LEAK = rb"C:\Users\exampleuser\Files\Projects\Blender-Bench\runs\r1\scene.blend"


def _chunk(ctype: bytes, payload: bytes) -> bytes:
    body = ctype + payload
    return (struct.pack(">I", len(payload)) + body
            + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF))


def _png(*text: tuple[bytes, bytes]) -> bytes:
    """A valid 2x1 PNG carrying the given tEXt key/value pairs."""
    return (PNG_MAGIC
            + _chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 1, 8, 2, 0, 0, 0))
            + b"".join(_chunk(b"tEXt", k + b"\x00" + v) for k, v in text)
            + _chunk(b"IDAT", zlib.compress(b"\x00\xff\x00\x00\x00\x00\xff"))
            + _chunk(b"IEND", b""))


def _idats(data: bytes) -> list[bytes]:
    out = []
    pos = len(PNG_MAGIC)
    while pos < len(data):
        length = int.from_bytes(data[pos:pos + 4], "big")
        end = pos + 12 + length
        if data[pos + 4:pos + 8] == b"IDAT":
            out.append(data[pos:end])
        pos = end
    return out


def _render(tmp_path: Path, run: str, name: str, data: bytes) -> Path:
    d = tmp_path / run / "renders"
    d.mkdir(parents=True, exist_ok=True)
    path = d / name
    path.write_bytes(data)
    return path


def _sanitize(tmp_path: Path) -> int:
    return cli.main(["sanitize-renders", str(tmp_path)])


def _audit(tmp_path: Path) -> int:
    return cli.main(["audit-renders", str(tmp_path),
                     "--repo-root", REPO, "--home", HOME])


# --- sanitize ----------------------------------------------------------------

def test_sanitize_strips_the_leak_in_place(tmp_path):
    p = _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    assert _sanitize(tmp_path) == 0
    assert b"exampleuser" not in p.read_bytes()


def test_sanitize_preserves_pixels_exactly(tmp_path):
    before = _png((b"File", LEAK))
    p = _render(tmp_path, "run-a", "hero.png", before)
    assert _sanitize(tmp_path) == 0
    after = p.read_bytes()
    assert _idats(after) == _idats(before)
    assert _idats(after)  # guard: the helper actually found one


def test_sanitize_is_idempotent(tmp_path):
    p = _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    assert _sanitize(tmp_path) == 0
    once = p.read_bytes()
    assert _sanitize(tmp_path) == 0
    assert p.read_bytes() == once


def test_sanitize_leaves_a_clean_png_byte_identical(tmp_path):
    p = _render(tmp_path, "run-a", "hero.png", _png())
    before = p.read_bytes()
    assert _sanitize(tmp_path) == 0
    assert p.read_bytes() == before
    assert not list(p.parent.glob("*.tmp"))


def test_sanitize_walks_nested_animation_frames(tmp_path):
    d = tmp_path / "run-a" / "renders" / "anim"
    d.mkdir(parents=True)
    (d / "f_001.png").write_bytes(_png((b"File", LEAK)))
    assert _sanitize(tmp_path) == 0
    assert b"exampleuser" not in (d / "f_001.png").read_bytes()


def test_sanitize_reports_changed_and_scanned(tmp_path, capsys):
    _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    _render(tmp_path, "run-a", "turn_00.png", _png())
    assert _sanitize(tmp_path) == 0
    assert "sanitize-renders: 1 changed, 0 unreadable, 2 scanned" \
        in capsys.readouterr().out


def test_sanitize_skips_unreadable_and_leaves_it_for_audit(tmp_path, monkeypatch):
    _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    real = Path.read_bytes

    def boom(self, *a, **k):
        if self.suffix == ".png":
            raise OSError("disk on fire")
        return real(self, *a, **k)

    monkeypatch.setattr(Path, "read_bytes", boom)
    assert _sanitize(tmp_path) == 0  # not fatal here
    monkeypatch.undo()
    assert _audit(tmp_path) == 1     # audit is the closed gate


def test_sanitize_rejects_missing_dir(tmp_path):
    assert _sanitize(tmp_path / "nope") == 2


# --- audit -------------------------------------------------------------------

def test_audit_catches_a_planted_path_in_a_text_chunk(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    assert _audit(tmp_path) == 1


def test_audit_catches_a_home_path_outside_the_repo(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "hero.png",
            _png((b"File", rb"C:\Users\exampleuser\Desktop\notes.txt")))
    assert _audit(tmp_path) == 1


def test_audit_catches_a_forward_slash_path(tmp_path, monkeypatch):
    """Blender writes '/' paths too; matching one encoding is how leaks hide."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "hero.png",
            _png((b"File", b"C:/Users/exampleuser/Files/Projects/Blender-Bench/x")))
    assert _audit(tmp_path) == 1


def test_audit_catches_a_planted_secret_value(tmp_path, monkeypatch):
    secret = "totally-opaque-value-with-no-known-shape"
    monkeypatch.setenv("SOME_API_KEY", secret)
    _render(tmp_path, "run-a", "hero.png",
            _png((b"Comment", secret.encode())))
    assert _audit(tmp_path) == 1


def test_audit_scans_non_png_files_too(tmp_path, monkeypatch):
    """The channel is 'everything under renders/', not 'the *.png we thought of'."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "capture_result.json",
            b'{"out": "C:\\\\Users\\\\exampleuser\\\\x.blend"}')
    assert _audit(tmp_path) == 1


def test_audit_is_clean_on_a_sanitized_dir(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    _render(tmp_path, "run-a", "turn_00.png", _png((b"Scene", b"Scene")))
    assert _sanitize(tmp_path) == 0
    assert _audit(tmp_path) == 0


def test_audit_exits_0_on_a_clean_render_dir(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "hero.png", _png())
    assert _audit(tmp_path) == 0


def test_audit_is_read_only(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    p = _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    before = p.read_bytes()
    assert _audit(tmp_path) == 1
    assert p.read_bytes() == before  # renders abort, they never quarantine
    assert not list(p.parent.glob("*.withheld"))


def test_audit_never_prints_the_raw_secret(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SOME_API_KEY", FAKE_KEY)
    _render(tmp_path, "run-a", "hero.png", _png((b"Comment", FAKE_KEY.encode())))
    assert _audit(tmp_path) == 1
    captured = capsys.readouterr()
    assert FAKE_KEY not in captured.out
    assert FAKE_KEY not in captured.err


def test_audit_never_prints_the_raw_path(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    assert _audit(tmp_path) == 1
    captured = capsys.readouterr()
    assert "exampleuser" not in captured.out
    assert "exampleuser" not in captured.err


def test_audit_reports_the_pattern_and_byte_offset(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _render(tmp_path, "run-a", "hero.png", _png((b"File", LEAK)))
    assert _audit(tmp_path) == 1
    out = capsys.readouterr().out
    assert "repo-path" in out
    assert "@ byte " in out


def test_audit_fails_closed_on_an_unreadable_file(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    p = _render(tmp_path, "run-a", "hero.png", _png())
    real = Path.read_bytes

    def boom(self, *a, **k):
        if self.suffix == ".png":
            raise OSError("disk on fire")
        return real(self, *a, **k)

    monkeypatch.setattr(Path, "read_bytes", boom)
    findings = cli._audit_render_file(p, [], [])
    assert [f.pattern for f in findings] == ["unreadable-render"]


def test_audit_rejects_missing_dir(tmp_path):
    assert _audit(tmp_path / "nope") == 2


# --- screenshots channel (web-launch-044): transcript image sidecars are PNGs
# on the same public URL and carry the same tEXt path leak as renders. ---

def _screenshot(tmp_path: Path, run: str, name: str, data: bytes) -> Path:
    d = tmp_path / run / "screenshots"
    d.mkdir(parents=True, exist_ok=True)
    path = d / name
    path.write_bytes(data)
    return path


def test_sanitize_strips_the_leak_in_a_screenshot(tmp_path):
    p = _screenshot(tmp_path, "run-a", "deadbeefdeadbeef.png", _png((b"File", LEAK)))
    assert _sanitize(tmp_path) == 0
    assert b"exampleuser" not in p.read_bytes()


def test_audit_catches_a_planted_path_in_a_screenshot(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _screenshot(tmp_path, "run-a", "deadbeefdeadbeef.png", _png((b"File", LEAK)))
    assert _audit(tmp_path) == 1


# --- splat artifacts: the sky is a Blender render and views.json embeds the .blend path --------------

def _splat(tmp_path: Path, run: str, name: str, data: bytes) -> Path:
    d = tmp_path / run / "splat"
    d.mkdir(parents=True, exist_ok=True)
    path = d / name
    path.write_bytes(data)
    return path


def test_sanitize_strips_the_leak_in_the_splat_sky(tmp_path):
    p = _splat(tmp_path, "run-a", "sky_equirect.png", _png((b"File", LEAK)))
    assert _sanitize(tmp_path) == 0
    assert b"exampleuser" not in p.read_bytes()


def test_audit_catches_a_planted_path_in_the_splat_sky(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    _splat(tmp_path, "run-a", "sky_equirect.png", _png((b"File", LEAK)))
    assert _audit(tmp_path) == 1


def test_sanitize_drops_the_blend_path_from_splat_views(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    import json
    p = _splat(tmp_path, "run-a", "views.json", json.dumps(
        {"scene": LEAK.decode(), "res": 1024, "hero_target": [0, 1, 2], "views": []}).encode())
    assert _audit(tmp_path) == 1  # the raw file would abort the publish
    assert _sanitize(tmp_path) == 0
    data = json.loads(p.read_text())
    assert "scene" not in data and data["hero_target"] == [0, 1, 2]
    assert _audit(tmp_path) == 0
