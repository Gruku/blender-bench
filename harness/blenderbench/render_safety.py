"""Pure helpers for the render publication gate.

Blender stamps the absolute output filepath into every PNG it writes, as a
`tEXt` metadata chunk (alongside Camera, Date, Frame, RenderTime, Scene, Time):

    tEXt File\\0C:\\Users\\<user>\\...\\runs\\<run-id>\\scene.blend

Renders ship to the same public, unauthenticated site as transcripts, and have
shipped since day one — so this leak predates the transcript gate and was
already live. Renders therefore pass the same two-step gate at the publish
boundary:

    sanitize (strip_png_metadata, in place)  ->  audit (raw-byte scan, enforce)

with one deliberate difference: renders ABORT, they do not quarantine. A
transcript that hits can be withheld because the run survives without it. A
render cannot be withheld — the site needs it — and a path surviving the
stripper means the stripper is broken and we do not understand the format.
So the render audit fails the publish outright. Fail closed.

Everything here is pure — no I/O — so it is fully unit-testable; the
filesystem side lives in cli.py.
"""

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

# The three PNG text chunk types (spec 11.3.4). tEXt is latin-1 key\0value,
# zTXt is deflate-compressed, iTXt is UTF-8 and optionally compressed. All
# three are pure metadata: nothing that renders a pixel lives in them.
_TEXT_CHUNKS = frozenset((b"tEXt", b"iTXt", b"zTXt"))

UNREADABLE_PATTERN = "unreadable-render"


def strip_png_metadata(data: bytes) -> bytes:
    """Drop every text chunk from a PNG, losslessly. Pixels are untouched.

    PNG is a chunk stream: an 8-byte magic, then `length(4) type(4) data(len)
    crc(4)` repeated to IEND. Every chunk carries its OWN CRC over its own
    type+data, so dropping whole chunks needs no CRC recomputation and no
    re-encoding — the surviving chunks (IHDR, PLTE, IDAT, IEND, gAMA, pHYs,
    ...) are copied through byte-for-byte. That is the whole point: this is
    metadata removal, not a decode/re-encode round trip. Decoding via an image
    library would re-compress IDAT and silently change the published pixels.

    Anything we cannot confidently parse — bad magic, truncated chunk, garbage
    chunk type, no IEND — is returned UNCHANGED. This function is not the gate;
    the auditor is, and it scans raw bytes precisely so that a file this
    function declined to touch cannot slip through unnoticed.

    Idempotent: a PNG with no text chunks is returned as the identical object.
    """
    if not data.startswith(PNG_MAGIC):
        return data

    kept = [PNG_MAGIC]
    pos = len(PNG_MAGIC)
    end_of_stream = len(data)
    dropped = False
    saw_iend = False

    while pos < end_of_stream:
        if pos + 12 > end_of_stream:      # length+type+crc is the 12-byte floor
            return data
        length = int.from_bytes(data[pos:pos + 4], "big")
        ctype = data[pos + 4:pos + 8]
        if not ctype.isalpha():           # chunk types are 4 ASCII letters
            return data
        chunk_end = pos + 12 + length
        if chunk_end > end_of_stream:     # truncated payload
            return data
        if ctype in _TEXT_CHUNKS:
            dropped = True
        else:
            kept.append(data[pos:chunk_end])
        pos = chunk_end
        if ctype == b"IEND":
            saw_iend = True
            break

    if not saw_iend:
        return data
    if not dropped:
        return data

    # Preserve anything trailing IEND byte-for-byte. Nothing should be there,
    # but this function's contract is "remove text chunks", not "normalize".
    kept.append(data[pos:])
    return b"".join(kept)
