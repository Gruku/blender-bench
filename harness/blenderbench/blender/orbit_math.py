# User intent: pure Blender-independent orbit framing math so subject-bounds,
# fit-distance and camera-path logic is unit-testable without Blender AND can be
# exec()'d verbatim inside Blender by the Task-2 render script. NO bpy/mathutils
# imports (stdlib math only) — plain floats and (x, y, z) / bounds tuples.
#
# Conventions:
#   * Blender world axes are Z-up: horizontal spans X and Y, height is Z.
#   * A "size" is an (sx, sy, sz) extent tuple.
#   * "bounds" is a ((min_x, min_y, min_z), (max_x, max_y, max_z)) AABB.
#   * angles/elevations are radians.
import math

# Dominant-flat-plane heuristic (ported from apps/web/lib/sceneFraming.ts, Z-up):
# a mesh is a floor/water/road to skip when it is BOTH nearly flat (height under
# 3% of its own horizontal max) AND horizontally dominant (its horizontal max
# covers > 60% of the whole scene's horizontal extent).
FLAT_RATIO = 0.03
DOMINANT_RATIO = 0.60

# Half-diagonal of a degenerate (zero-size) box would be 0; keep a small positive
# radius so downstream fit-distance math never divides by zero / collapses.
MIN_RADIUS = 1e-4

# Practical elevation band for the orbit camera (avoids top-down / grazing shots).
ELEVATION_MIN_RAD = math.radians(10.0)
ELEVATION_MAX_RAD = math.radians(60.0)

# Validation ranges for the [capture] orbit settings (see task-1 brief).
ORBIT_FRAMES_RANGE = (4, 300)
ORBIT_FPS_RANGE = (1, 60)
ORBIT_RESOLUTION_RANGE = (128, 2160)
ORBIT_SAMPLES_RANGE = (1, 1024)
ORBIT_MARGIN_RANGE = (1.0, 2.0)


def _finite(x) -> bool:
    return isinstance(x, (int, float)) and math.isfinite(x)


# --- settings validation -------------------------------------------------

def validate_orbit_settings(settings) -> None:
    """Raise ValueError if any orbit_* field on `settings` is out of range.

    Task 2's launch wrapper calls this before starting Blender so bad config
    fails fast on the harness side rather than mid-render. `settings` is any
    object exposing the orbit_* attributes of CaptureSettings.
    """
    problems: list[str] = []

    def _check_range(name, value, lo, hi):
        if not _finite(value) or not (lo <= value <= hi):
            problems.append(f"{name}={value!r} outside [{lo}, {hi}]")

    _check_range("orbit_frames", settings.orbit_frames, *ORBIT_FRAMES_RANGE)
    _check_range("orbit_fps", settings.orbit_fps, *ORBIT_FPS_RANGE)
    _check_range("orbit_resolution", settings.orbit_resolution,
                 *ORBIT_RESOLUTION_RANGE)
    _check_range("orbit_samples", settings.orbit_samples, *ORBIT_SAMPLES_RANGE)
    _check_range("orbit_margin", settings.orbit_margin, *ORBIT_MARGIN_RANGE)
    if not _finite(settings.orbit_timeout_s) or settings.orbit_timeout_s <= 0:
        problems.append(
            f"orbit_timeout_s={settings.orbit_timeout_s!r} must be positive")

    if problems:
        raise ValueError("invalid orbit settings: " + "; ".join(problems))


# --- bounds hygiene + geometry ------------------------------------------

def is_valid_bounds(bounds) -> bool:
    """True when `bounds` is a finite AABB with max >= min on every axis."""
    try:
        (mnx, mny, mnz), (mxx, mxy, mxz) = bounds
    except (TypeError, ValueError):
        return False
    vals = (mnx, mny, mnz, mxx, mxy, mxz)
    if not all(_finite(v) for v in vals):
        return False
    return mxx >= mnx and mxy >= mny and mxz >= mnz


def box_size(bounds):
    (mnx, mny, mnz), (mxx, mxy, mxz) = bounds
    return (mxx - mnx, mxy - mny, mxz - mnz)


def box_center(bounds):
    (mnx, mny, mnz), (mxx, mxy, mxz) = bounds
    return ((mnx + mxx) / 2.0, (mny + mxy) / 2.0, (mnz + mxz) / 2.0)


def union_box(boxes):
    """Union AABB of a non-empty iterable of bounds."""
    boxes = list(boxes)
    if not boxes:
        raise ValueError("union_box requires at least one box")
    mns = [b[0] for b in boxes]
    mxs = [b[1] for b in boxes]
    lo = (min(m[0] for m in mns), min(m[1] for m in mns), min(m[2] for m in mns))
    hi = (max(m[0] for m in mxs), max(m[1] for m in mxs), max(m[2] for m in mxs))
    return (lo, hi)


def horizontal_extent(size) -> float:
    """Horizontal (X/Y) footprint of an (sx, sy, sz) size, Z-up."""
    return max(size[0], size[1])


def is_flat_dominant(size, scene_horizontal_extent) -> bool:
    """Whether a mesh's size marks it as a ground/water/road plane to exclude.

    horizontal = max(sx, sy); flat = sz < FLAT_RATIO*horizontal;
    dominant = horizontal > DOMINANT_RATIO*scene_horizontal_extent.
    """
    horizontal = horizontal_extent(size)
    if horizontal <= 0.0:
        return False
    flat = size[2] < FLAT_RATIO * horizontal
    dominant = horizontal > DOMINANT_RATIO * scene_horizontal_extent
    return flat and dominant


def select_subject_bounds(candidates):
    """Pick the framing AABB from candidate object bounds.

    Drops invalid/non-finite candidates, then excludes flat-dominant planes
    (floors/water/roads). If every candidate is excluded, falls back to the
    complete valid set. Returns the union AABB, or None when there is no usable
    geometry (caller then reports ``not_needed``).
    """
    valid = [b for b in candidates if is_valid_bounds(b)]
    if not valid:
        return None
    scene_ext = horizontal_extent(box_size(union_box(valid)))
    kept = [b for b in valid
            if not is_flat_dominant(box_size(b), scene_ext)]
    if not kept:
        kept = valid
    return union_box(kept)


def subject_center_radius(bounds):
    """(center, radius) of a subject AABB.

    radius = half the world-space diagonal, floored at MIN_RADIUS so degenerate
    (zero-size) boxes still frame.
    """
    sx, sy, sz = box_size(bounds)
    diagonal = math.sqrt(sx * sx + sy * sy + sz * sz)
    return box_center(bounds), max(diagonal / 2.0, MIN_RADIUS)


# --- fit distance --------------------------------------------------------

def perspective_fit_distance(radius, horizontal_fov, vertical_fov, margin):
    """Camera distance that fits `radius` inside the narrowest projection angle.

    distance = radius / sin(min(hfov, vfov) / 2) * margin
    """
    half_angle = min(horizontal_fov, vertical_fov) / 2.0
    s = math.sin(half_angle)
    if s <= 0.0:
        raise ValueError("field of view must be positive")
    return radius / s * margin


def orthographic_fit_scale(radius, margin):
    """Starting ortho scale: bounding-sphere diameter times `margin`."""
    return 2.0 * radius * margin


# --- camera path ---------------------------------------------------------

def spherical_offset(distance, angle, elevation):
    """Z-up camera offset from the subject center (matches capture_bpy's rig).

    Returns an (x, y, z) tuple to add to the subject center.
    """
    ce = math.cos(elevation)
    return (distance * math.cos(angle) * ce,
            distance * math.sin(angle) * ce,
            distance * math.sin(elevation))


def orbit_angles(frame_count, start_azimuth=0.0):
    """Exactly `frame_count` azimuth angles, evenly spaced over one full turn.

    No duplicated endpoint: the wrap from the last frame back to frame zero has
    the same step as every other transition, so the loop is seamless.
    """
    if frame_count <= 0:
        raise ValueError("frame_count must be positive")
    step = 2.0 * math.pi / frame_count
    return [start_azimuth + step * i for i in range(frame_count)]


def orbit_offsets(distance, frame_count, start_azimuth, elevation):
    """Per-frame (x, y, z) camera offsets for a full seamless orbit."""
    return [spherical_offset(distance, a, elevation)
            for a in orbit_angles(frame_count, start_azimuth)]


def azimuth_elevation_from_position(position, center):
    """Derive (azimuth, elevation) radians of `position` seen from `center`."""
    dx = position[0] - center[0]
    dy = position[1] - center[1]
    dz = position[2] - center[2]
    azimuth = math.atan2(dy, dx)
    horizontal = math.hypot(dx, dy)
    elevation = math.atan2(dz, horizontal)
    return azimuth, elevation


def clamp_elevation(elevation, lo=ELEVATION_MIN_RAD, hi=ELEVATION_MAX_RAD):
    """Clamp an elevation (radians) into the practical [lo, hi] band."""
    return max(lo, min(hi, elevation))
