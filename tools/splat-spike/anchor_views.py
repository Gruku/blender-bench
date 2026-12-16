# User intent: the operator marks a splat view that looks bad (an "anchor"); the upgrade plans extra cameras for the part of
# the scene that view shows, with the same coverage algorithm as the main cameras, so that view gets better. This is the
# pure half (numpy only, no Blender) so the geometry and the budget split are unit-testable; view_planner turns it into cameras.
"""Focus regions for the splat upgrade's anchors.

An anchor is {id, position, target, fov_deg} in Blender world coordinates (Z-up): where the operator stood in the viewer,
what they looked at, and the horizontal FOV of the square frame they saw. view_planner turns each one into a focus region:
the surface the anchor camera sees (frustum + occlusion, done by the planner's own visibility test), weighted here toward
the look-at target; summarised here as a centre, a radius and the hemisphere of directions worth viewing it from. The
planner's coverage greedy then places the anchor's cameras over that region exactly as it places the main cameras.

    budget(n_added, n_anchors, frac, per_anchor_max)   how many views each anchor gets
    look_at(position, target)                           Blender camera-to-world matrix (looks down -Z, world Z up)
    frustum_weights(depth, ratio, dist, target_gap)     per-point weight of the surface the anchor camera sees
    summarize(points, normals, weights, position)       region centre, radius, flat or not, viewing axis and half angle
    cap_dirs(axis, half_deg, n, elev_deg)               unit directions spread over a cap of the sphere
    focus_distances(radius, hfov, dist, min_dist)       camera distances that frame the region at several scales
    inside(position, bounds)                            within the scene bounds plus BOUNDS_PAD of their span
"""
import math

try:  # budget() is pure python: the console (no numpy) reads it for the Increase fidelity estimate
    import numpy as np
except ImportError:  # pragma: no cover
    np = None

BOUNDS_PAD = 0.75        # cameras may sit this many bounds-spans outside the robust scene bounds
CORE = 0.4               # points weighing at least this share of the heaviest make up the region's core
FLAT_COHERENCE = 0.85    # |mean facing normal| of the core from here on: a flat surface (signage, a wall, a floor)
FLAT_HALF_DEG = 80.0     # a flat region is viewed from its front hemisphere, grazing to frontal
SUBJECT_HALF_DEG = 100.0  # anything else from the arc around the anchor's side of it (a subject's back, say)
DIST_FACTORS = (0.5, 0.75, 1.1, 1.6, 2.4)  # camera distance as a multiple of the one that frames the region
MAX_REACH = 2.5          # ... but never beyond this many of the anchor camera's own target distances
GOLDEN = math.pi * (3.0 - math.sqrt(5.0))


def budget(n_added, n_anchors, frac, per_anchor_max):
    """Views per anchor: round(frac * n_added) shared evenly (earlier anchors take the remainder), at most per_anchor_max
    each, never fewer than one per anchor (an operator-marked view always gets rendered) as long as n_added allows."""
    if n_anchors <= 0 or n_added <= 0:
        return []
    total = int(round(max(0.0, min(frac, 1.0)) * n_added))
    total = min(total, n_anchors * max(1, int(per_anchor_max)))
    total = min(max(total, n_anchors), n_added)  # one each, but never past what the upgrade adds
    base, extra = divmod(total, n_anchors)
    counts = [base + (1 if i < extra else 0) for i in range(n_anchors)]
    if total < n_anchors:  # n_added smaller than the anchors: the first ones get a view
        counts = [1 if i < total else 0 for i in range(n_anchors)]
    return [min(c, max(1, int(per_anchor_max))) for c in counts]


def look_at(position, target):
    """Camera-to-world matrix (4 x 4 nested lists) looking from position at target: -Z forward, +Y up, world Z up, the
    same as Blender's to_track_quat("-Z", "Y") the planner and render_views use."""
    p, t = np.asarray(position, float), np.asarray(target, float)
    fwd = t - p
    n = float(np.linalg.norm(fwd))
    if n < 1e-9:
        raise ValueError("position and target coincide")
    fwd /= n
    up = np.array([0.0, 0.0, 1.0])
    if abs(float(fwd @ up)) > 0.9999:  # straight up / down: any horizontal heading will do
        up = np.array([0.0, 1.0, 0.0])
    x = np.cross(fwd, up)
    x /= np.linalg.norm(x)
    y = np.cross(x, fwd)
    m = np.eye(4)
    m[:3, 0], m[:3, 1], m[:3, 2], m[:3, 3] = x, y, -fwd, p
    return m.tolist()


def frustum_weights(depth, ratio, dist, target_gap):
    """How much each surface point the anchor camera sees counts toward its region. depth: along the view axis; ratio:
    max(|x|, |y|) / (tan(hfov / 2) * depth), 0 at the frame centre and 1 at its edge; dist: the anchor's own distance to
    its target; target_gap: the point's distance to the target, in units of the half frame width at the target. Points
    near the centre and near the target count most; the background far behind the target fades out (1.6 to 3.2 times
    its distance) because it is not what the operator was looking at. The look-at target is the orbit pivot, normally on the
    subject, so the weight falls off within about a third of the half frame width: a floor around a subject stays context
    (weight 0.1) instead of becoming the region."""
    depth, ratio, gap = (np.asarray(a, float) for a in (depth, ratio, target_gap))
    deep = np.clip((3.2 * dist - depth) / (1.6 * dist), 0.0, 1.0)
    centre = 1.0 - 0.6 * np.clip(ratio, 0.0, 1.0) ** 2
    near_target = 0.1 + 0.9 * np.exp(-0.5 * (gap / 0.35) ** 2)
    return deep * centre * near_target


def summarize(points, normals, weights, position):
    """The region the weighted points make up, seen from the anchor camera at position. Returns {"center", "radius",
    "n", "coherence", "flat", "axis", "half_deg"}: centre = weighted mean of the core (weights >= CORE of the max);
    radius = the 90th percentile distance of the core to it; coherence = length of the core's mean normal after turning
    every normal toward the camera (1 = one flat face); a flat region is viewed from the hemisphere around that normal,
    anything else from the arc around the direction from its centre to the camera."""
    P, N, w = (np.asarray(a, float) for a in (points, normals, weights))
    pos = np.asarray(position, float)
    core = w >= CORE * float(w.max())
    P, N, w = P[core], N[core], w[core]
    centre = (P * w[:, None]).sum(axis=0) / w.sum()
    radius = float(np.quantile(np.linalg.norm(P - centre, axis=1), 0.9))
    toward = pos - P
    sign = np.where(np.einsum("ij,ij->i", N, toward) < 0.0, -1.0, 1.0)
    mean_n = ((N * sign[:, None]) * w[:, None]).sum(axis=0) / w.sum()
    coherence = float(np.linalg.norm(mean_n))
    flat = coherence >= FLAT_COHERENCE
    if flat:
        axis = mean_n / coherence
    else:
        axis = pos - centre
        axis = axis / max(float(np.linalg.norm(axis)), 1e-9)
    return {"center": centre.tolist(), "radius": radius, "n": int(len(P)), "coherence": round(coherence, 3),
            "flat": bool(flat), "axis": axis.tolist(), "half_deg": FLAT_HALF_DEG if flat else SUBJECT_HALF_DEG}


def cap_dirs(axis, half_deg, n, elev_deg=(-90.0, 90.0)):
    """About n unit directions spread evenly (Fibonacci) over the cap of the sphere within half_deg of axis, kept only
    where their elevation above the horizon lies within elev_deg (fewer come back when the cap is clipped)."""
    a = np.asarray(axis, float)
    a = a / np.linalg.norm(a)
    h = np.array([0.0, 0.0, 1.0]) if abs(a[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    u = np.cross(a, h)
    u /= np.linalg.norm(u)
    v = np.cross(a, u)
    i = np.arange(max(int(n), 1))
    cos_t = 1.0 - (1.0 - math.cos(math.radians(half_deg))) * (i + 0.5) / len(i)
    sin_t = np.sqrt(np.maximum(0.0, 1.0 - cos_t ** 2))
    phi = GOLDEN * i
    d = cos_t[:, None] * a + sin_t[:, None] * (np.cos(phi)[:, None] * u + np.sin(phi)[:, None] * v)
    elev = np.degrees(np.arcsin(np.clip(d[:, 2], -1.0, 1.0)))
    return d[(elev >= elev_deg[0]) & (elev <= elev_deg[1])]


def focus_distances(radius, hfov, dist, min_dist):
    """Camera distances to the region centre: the one that frames the region (radius over tan(hfov / 2), a little loose)
    times DIST_FACTORS, no closer than min_dist and no farther than MAX_REACH times the anchor camera's own distance."""
    fit = 1.2 * radius / math.tan(hfov / 2.0)
    return sorted({round(float(np.clip(fit * f, min_dist, max(MAX_REACH * dist, min_dist))), 6) for f in DIST_FACTORS})


def inside(position, bounds):
    lo, hi = (np.asarray(b, float) for b in bounds)
    pad = BOUNDS_PAD * float(np.max(hi - lo))
    p = np.asarray(position, float)
    return bool(np.all(p >= lo - pad) and np.all(p <= hi + pad))
