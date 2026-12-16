# User intent: one place that turns a --frames spec into frame numbers, usable by Blender scripts and by plain Python
# (the 4D probe job and its tests), so "which frames does this run render" never differs between them.
"""parse_frames(spec, start, end) -> [frame, ...]

  ""            every frame start..end
  "A-B[:step]"  A..B inclusive, every step-th (a single "A" means just A)
  "mid:N"       N consecutive frames centred in start..end (all of them when the range has fewer than N)

count_frames(spec, start=None, end=None) -> int | None: how many frames a spec names when that is known without the
scene (an explicit range, or mid:N), else None.
"""


def parse_frames(spec, start, end):
    spec = (spec or "").strip()
    if not spec:
        return list(range(start, end + 1))
    if spec.startswith("mid:"):
        n = int(spec[4:])
        if n < 1:
            raise ValueError("mid:N needs N >= 1, got %r" % spec)
        total = end - start + 1
        n = min(n, total)
        first = start + (total - n) // 2
        return list(range(first, first + n))
    rng, _, step = spec.partition(":")
    a, _, b = rng.partition("-")
    lo, hi, st = int(a), int(b or a), int(step or 1)
    if st < 1 or hi < lo:
        raise ValueError("bad frame range %r" % spec)
    return list(range(lo, hi + 1, st))


def count_frames(spec, start=None, end=None):
    spec = (spec or "").strip()
    if spec.startswith("mid:"):
        n = int(spec[4:])
        return min(n, end - start + 1) if start is not None and end is not None else n
    if not spec:
        return end - start + 1 if start is not None and end is not None else None
    return len(parse_frames(spec, 0, 0))
