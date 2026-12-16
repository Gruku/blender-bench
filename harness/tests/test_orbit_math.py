# User intent: lock the pure orbit-framing contract (subject filtering, fit
# distance, camera path) so Task 2's bpy render script can rely on it without
# Blender, and regressions in the math surface as unit-test failures.
import math
from types import SimpleNamespace

import pytest

from blenderbench.blender import orbit_math as om


def _settings(**over):
    base = dict(
        orbit_frames=60,
        orbit_fps=15,
        orbit_resolution=768,
        orbit_samples=16,
        orbit_margin=1.20,
        orbit_timeout_s=600,
    )
    base.update(over)
    return SimpleNamespace(**base)


# --- settings validation -------------------------------------------------

def test_validate_accepts_production_defaults():
    om.validate_orbit_settings(_settings())  # must not raise


@pytest.mark.parametrize("field,bad", [
    ("orbit_frames", 3),
    ("orbit_frames", 301),
    ("orbit_fps", 0),
    ("orbit_fps", 61),
    ("orbit_resolution", 127),
    ("orbit_resolution", 2161),
    ("orbit_samples", 0),
    ("orbit_samples", 1025),
    ("orbit_margin", 0.99),
    ("orbit_margin", 2.01),
    ("orbit_timeout_s", 0),
    ("orbit_timeout_s", -5),
])
def test_validate_rejects_out_of_range(field, bad):
    with pytest.raises(ValueError):
        om.validate_orbit_settings(_settings(**{field: bad}))


@pytest.mark.parametrize("field,edge", [
    ("orbit_frames", 4),
    ("orbit_frames", 300),
    ("orbit_fps", 1),
    ("orbit_fps", 60),
    ("orbit_resolution", 128),
    ("orbit_resolution", 2160),
    ("orbit_samples", 1),
    ("orbit_samples", 1024),
    ("orbit_margin", 1.0),
    ("orbit_margin", 2.0),
    ("orbit_timeout_s", 1),
])
def test_validate_accepts_range_edges(field, edge):
    om.validate_orbit_settings(_settings(**{field: edge}))  # inclusive edges ok


# --- dominant-flat-plane heuristic (Z-up) --------------------------------

def test_large_flat_plane_excluded():
    assert om.is_flat_dominant((40.0, 40.0, 0.1), 40.0) is True


def test_small_flat_rug_retained():
    # flat but not horizontally dominant
    assert om.is_flat_dominant((2.0, 2.0, 0.05), 40.0) is False


def test_dominant_tall_building_retained():
    # horizontally dominant but not flat
    assert om.is_flat_dominant((30.0, 30.0, 20.0), 40.0) is False


def test_compact_tall_subject_retained():
    assert om.is_flat_dominant((5.0, 5.0, 4.0), 40.0) is False


def test_degenerate_zero_size_is_safe():
    assert om.is_flat_dominant((0.0, 0.0, 0.0), 40.0) is False


# --- bounds hygiene ------------------------------------------------------

def test_valid_bounds_accepts_normal_box():
    assert om.is_valid_bounds(((-1.0, -1.0, -1.0), (1.0, 2.0, 3.0))) is True


def test_valid_bounds_rejects_inverted():
    assert om.is_valid_bounds(((1.0, 0.0, 0.0), (-1.0, 1.0, 1.0))) is False


@pytest.mark.parametrize("bad", [float("inf"), float("-inf"), float("nan")])
def test_valid_bounds_rejects_non_finite(bad):
    assert om.is_valid_bounds(((0.0, 0.0, 0.0), (bad, 1.0, 1.0))) is False


# --- subject selection ---------------------------------------------------

def test_select_excludes_flat_plane_keeps_subject():
    plane = ((-20.0, -20.0, -0.05), (20.0, 20.0, 0.05))   # 40x40x0.1 ground
    subject = ((-2.0, -2.0, 0.0), (2.0, 2.0, 4.0))        # small cabin
    box = om.select_subject_bounds([plane, subject])
    assert box == subject


def test_select_all_flat_falls_back_to_complete_bounds():
    a = ((-20.0, -20.0, -0.05), (20.0, 20.0, 0.05))
    b = ((-18.0, -18.0, -0.05), (30.0, 30.0, 0.05))
    box = om.select_subject_bounds([a, b])
    assert box == om.union_box([a, b])


def test_select_empty_returns_none():
    assert om.select_subject_bounds([]) is None


def test_select_all_invalid_returns_none():
    bad = ((0.0, 0.0, 0.0), (float("nan"), 1.0, 1.0))
    assert om.select_subject_bounds([bad]) is None


# --- center + radius -----------------------------------------------------

def test_center_and_radius_of_union():
    box = ((-1.0, -2.0, 0.0), (1.0, 2.0, 6.0))
    center, radius = om.subject_center_radius(box)
    assert center == pytest.approx((0.0, 0.0, 3.0))
    # half of the world-space diagonal: sqrt(2^2 + 4^2 + 6^2) / 2
    assert radius == pytest.approx(math.sqrt(4 + 16 + 36) / 2)


def test_radius_has_positive_minimum_for_degenerate_box():
    box = ((1.0, 1.0, 1.0), (1.0, 1.0, 1.0))
    _, radius = om.subject_center_radius(box)
    assert radius > 0.0


# --- fit distance --------------------------------------------------------

def test_perspective_fit_distance_uses_narrow_fov_and_margin():
    radius, hfov, vfov, margin = 2.0, 1.0, 0.5, 1.2
    d = om.perspective_fit_distance(radius, hfov, vfov, margin)
    assert d == pytest.approx(radius / math.sin(0.5 / 2) * margin)


def test_orthographic_fit_scale_is_diameter_times_margin():
    assert om.orthographic_fit_scale(2.0, 1.2) == pytest.approx(2.0 * 2.0 * 1.2)


# --- camera path ---------------------------------------------------------

def test_orbit_angles_count_and_uniform_step_no_duplicate_endpoint():
    frames = 60
    start = 0.3
    angles = om.orbit_angles(frames, start)
    assert len(angles) == frames
    step = 2.0 * math.pi / frames
    diffs = [angles[i + 1] - angles[i] for i in range(frames - 1)]
    for d in diffs:
        assert d == pytest.approx(step)
    # the wrap from the last frame back to frame zero is the same step
    wrap = (angles[0] + 2.0 * math.pi) - angles[-1]
    assert wrap == pytest.approx(step)
    # no duplicated endpoint
    assert angles[-1] != pytest.approx(angles[0] + 2.0 * math.pi)


def test_spherical_offset_zup_convention():
    # angle 0, elevation 0 -> straight out along +X
    assert om.spherical_offset(5.0, 0.0, 0.0) == pytest.approx((5.0, 0.0, 0.0))
    # matches capture_bpy's turntable formula for a sample
    dist, ang, elev = 3.0, 0.7, math.radians(20.0)
    expected = (dist * math.cos(ang) * math.cos(elev),
                dist * math.sin(ang) * math.cos(elev),
                dist * math.sin(elev))
    assert om.spherical_offset(dist, ang, elev) == pytest.approx(expected)


# --- azimuth / elevation from a camera position --------------------------

def test_azimuth_elevation_from_position_roundtrips_with_offset():
    center = (1.0, 2.0, 3.0)
    dist, az, el = 5.0, 0.7, math.radians(35.0)
    offset = om.spherical_offset(dist, az, el)
    pos = (center[0] + offset[0], center[1] + offset[1], center[2] + offset[2])
    got_az, got_el = om.azimuth_elevation_from_position(pos, center)
    assert got_az == pytest.approx(az)
    assert got_el == pytest.approx(el)


def test_azimuth_elevation_level_shot_on_x_axis():
    az, el = om.azimuth_elevation_from_position((5.0, 0.0, 0.0), (0.0, 0.0, 0.0))
    assert az == pytest.approx(0.0)
    assert el == pytest.approx(0.0)


# --- elevation clamp -----------------------------------------------------

def test_clamp_elevation_below_min():
    assert om.clamp_elevation(math.radians(2.0)) == pytest.approx(math.radians(10.0))


def test_clamp_elevation_above_max():
    assert om.clamp_elevation(math.radians(85.0)) == pytest.approx(math.radians(60.0))


def test_clamp_elevation_within_range_unchanged():
    v = math.radians(30.0)
    assert om.clamp_elevation(v) == pytest.approx(v)
