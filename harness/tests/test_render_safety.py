import struct
import zlib

from blenderbench.render_safety import PNG_MAGIC, strip_png_metadata

# Test PNGs are built here, byte by byte. Nothing reads runs/ — it is
# gitignored and does not exist in CI.

REAL_LEAK = rb"C:\Users\exampleuser\Files\Projects\Blender-Bench\runs\r1\scene.blend"


def _chunk(ctype: bytes, payload: bytes) -> bytes:
    body = ctype + payload
    return (struct.pack(">I", len(payload)) + body
            + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF))


def _text(key: bytes, value: bytes) -> bytes:
    return _chunk(b"tEXt", key + b"\x00" + value)


def _idat() -> bytes:
    # One 2x1 RGB scanline, deflate-compressed exactly as a real PNG would.
    raw = b"\x00\xff\x00\x00\x00\x00\xff"
    return _chunk(b"IDAT", zlib.compress(raw))


def _ihdr() -> bytes:
    return _chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 1, 8, 2, 0, 0, 0))


def _png(*middle: bytes) -> bytes:
    return PNG_MAGIC + _ihdr() + b"".join(middle) + _idat() + _chunk(b"IEND", b"")


def _chunk_types(data: bytes) -> list[bytes]:
    """Walk a PNG and list its chunk types, in order."""
    types = []
    pos = len(PNG_MAGIC)
    while pos < len(data):
        length = int.from_bytes(data[pos:pos + 4], "big")
        types.append(data[pos + 4:pos + 8])
        pos += 12 + length
    return types


def _chunks_of_type(data: bytes, want: bytes) -> list[bytes]:
    """Every chunk of `want`, whole and unparsed — for byte-identity asserts."""
    out = []
    pos = len(PNG_MAGIC)
    while pos < len(data):
        length = int.from_bytes(data[pos:pos + 4], "big")
        end = pos + 12 + length
        if data[pos + 4:pos + 8] == want:
            out.append(data[pos:end])
        pos = end
    return out


# --- stripping ---------------------------------------------------------------

def test_strips_the_real_blender_filepath_leak():
    png = _png(_text(b"File", REAL_LEAK))
    out = strip_png_metadata(png)
    assert b"exampleuser" not in out
    assert b"tEXt" not in out


def test_strips_all_three_text_chunk_types():
    png = _png(_text(b"File", REAL_LEAK),
               _chunk(b"zTXt", b"File\x00\x00" + zlib.compress(REAL_LEAK)),
               _chunk(b"iTXt", b"File\x00\x00\x00\x00\x00" + REAL_LEAK))
    out = strip_png_metadata(png)
    assert _chunk_types(out) == [b"IHDR", b"IDAT", b"IEND"]
    assert b"exampleuser" not in out


def test_strips_every_key_blender_stamps():
    # The real set observed on staged renders.
    keys = [b"Camera", b"Date", b"File", b"Frame", b"RenderTime", b"Scene",
            b"Time"]
    png = _png(*[_text(k, b"value-" + k) for k in keys])
    out = strip_png_metadata(png)
    assert _chunk_types(out) == [b"IHDR", b"IDAT", b"IEND"]
    for key in keys:
        assert key not in out


# --- pixels are sacred -------------------------------------------------------

def test_idat_chunks_are_bit_identical():
    """The whole contract: lossless metadata removal, never a re-encode."""
    png = _png(_text(b"File", REAL_LEAK))
    out = strip_png_metadata(png)
    assert _chunks_of_type(out, b"IDAT") == _chunks_of_type(png, b"IDAT")
    assert _chunks_of_type(out, b"IDAT")  # guard: the helper actually found one


def test_ihdr_and_iend_are_bit_identical():
    png = _png(_text(b"File", REAL_LEAK))
    out = strip_png_metadata(png)
    for ctype in (b"IHDR", b"IEND"):
        assert _chunks_of_type(out, ctype) == _chunks_of_type(png, ctype)


def test_preserves_unrelated_ancillary_chunks_byte_for_byte():
    gama = _chunk(b"gAMA", struct.pack(">I", 45455))
    phys = _chunk(b"pHYs", struct.pack(">IIB", 2835, 2835, 1))
    png = _png(gama, _text(b"File", REAL_LEAK), phys)
    out = strip_png_metadata(png)
    assert _chunk_types(out) == [b"IHDR", b"gAMA", b"pHYs", b"IDAT", b"IEND"]
    assert gama in out and phys in out


def test_multiple_idat_chunks_all_survive_in_order():
    png = (PNG_MAGIC + _ihdr() + _text(b"File", REAL_LEAK)
           + _chunk(b"IDAT", zlib.compress(b"\x00\xff\x00\x00")[:4])
           + _chunk(b"IDAT", b"tail-bytes")
           + _chunk(b"IEND", b""))
    out = strip_png_metadata(png)
    assert _chunk_types(out) == [b"IHDR", b"IDAT", b"IDAT", b"IEND"]
    assert _chunks_of_type(out, b"IDAT") == _chunks_of_type(png, b"IDAT")


def test_data_after_iend_is_preserved():
    png = _png(_text(b"File", REAL_LEAK)) + b"trailing-garbage"
    out = strip_png_metadata(png)
    assert out.endswith(b"trailing-garbage")
    assert b"exampleuser" not in out


# --- idempotence & no-op -----------------------------------------------------

def test_is_idempotent():
    png = _png(_text(b"File", REAL_LEAK))
    once = strip_png_metadata(png)
    assert strip_png_metadata(once) == once


def test_clean_png_is_returned_unchanged():
    png = _png()
    assert strip_png_metadata(png) == png


# --- passthrough: this function is not the gate ------------------------------

def test_non_png_is_returned_unchanged():
    for data in (b"", b"not a png at all", b"\x89PNG-ish-but-no",
                 b"GIF89a" + REAL_LEAK):
        assert strip_png_metadata(data) == data


def test_truncated_png_is_returned_unchanged():
    png = _png(_text(b"File", REAL_LEAK))
    for cut in (9, 20, len(png) - 30, len(png) - 1):
        truncated = png[:cut]
        assert strip_png_metadata(truncated) == truncated


def test_chunk_claiming_more_bytes_than_exist_is_returned_unchanged():
    png = (PNG_MAGIC + _ihdr()
           + struct.pack(">I", 1 << 30) + b"tEXt" + b"short" )
    assert strip_png_metadata(png) == png


def test_garbage_chunk_type_is_returned_unchanged():
    png = PNG_MAGIC + _ihdr() + struct.pack(">I", 0) + b"\x00\x01\x02\x03" * 2
    assert strip_png_metadata(png) == png


def test_png_without_iend_is_returned_unchanged():
    png = PNG_MAGIC + _ihdr() + _text(b"File", REAL_LEAK) + _idat()
    assert strip_png_metadata(png) == png
    assert b"exampleuser" in png  # nothing was silently removed


def test_magic_only_is_returned_unchanged():
    assert strip_png_metadata(PNG_MAGIC) == PNG_MAGIC
