"""User intent: persist the exact hero camera (renders/camera.json) so the web 3D
viewer can open precisely where hero.png was shot, for new runs (capture) and old
ones (backfill). Pure stdlib math over duck-typed bpy datablocks, bundled ahead of
capture_bpy.py like lighting.py; there is ONE implementation of the fallback
framing and of the camera record, shared by capture and `bench camera-sidecar`.

camera.json conventions (all coordinates already glTF/three.js Y-up, right-handed,
metres; the camera looks down its local -Z with +Y up, same as three.js):
  position            [x, y, z]  = Blender (x, z, -y)
  quaternion          [x, y, z, w] = rotation of the camera in that Y-up world
  fov_y_deg           vertical FOV in degrees (three.js PerspectiveCamera.fov),
                      null for non-perspective cameras
  lens/sensor_*       raw Blender values; sensor_fit is AUTO|HORIZONTAL|VERTICAL
  shift_x/shift_y     Blender lens shift, fractions of the larger sensor dimension
"""
import math

CAMERA_SIDECAR_VERSION = 1
FALLBACK_ELEVATION_DEG = 25.0
FALLBACK_DISTANCE_FACTOR = 3.0


def scene_bbox(objects):
    """(center, radius) over mesh objects' world bound boxes; radius >= 0.5."""
    mins = [math.inf] * 3
    maxs = [-math.inf] * 3
    any_obj = False
    for o in objects:
        m = o.matrix_world
        for corner in o.bound_box:
            for i in range(3):
                v = sum(m[i][j] * corner[j] for j in range(3)) + m[i][3]
                mins[i] = min(mins[i], v)
                maxs[i] = max(maxs[i], v)
            any_obj = True
    if not any_obj:
        return (0.0, 0.0, 0.0), 1.0
    center = tuple((mins[i] + maxs[i]) / 2.0 for i in range(3))
    diag = math.sqrt(sum((maxs[i] - mins[i]) ** 2 for i in range(3)))
    return center, max(diag / 2.0, 0.5)


def fallback_pose(center, radius):
    """Auto-framed hero camera location (it looks at `center`)."""
    elev = math.radians(FALLBACK_ELEVATION_DEG)
    dist = radius * FALLBACK_DISTANCE_FACTOR
    return (center[0], center[1] - dist * math.cos(elev),
            center[2] + dist * math.sin(elev))


def _norm(v):
    n = math.sqrt(sum(c * c for c in v)) or 1.0
    return [c / n for c in v]


def _matrix_to_quat(r):
    """3x3 rotation (row-major nested) -> (x, y, z, w)."""
    t = r[0][0] + r[1][1] + r[2][2]
    if t > 0.0:
        s = math.sqrt(t + 1.0) * 2.0
        w = 0.25 * s
        x = (r[2][1] - r[1][2]) / s
        y = (r[0][2] - r[2][0]) / s
        z = (r[1][0] - r[0][1]) / s
    elif r[0][0] > r[1][1] and r[0][0] > r[2][2]:
        s = math.sqrt(1.0 + r[0][0] - r[1][1] - r[2][2]) * 2.0
        w = (r[2][1] - r[1][2]) / s
        x = 0.25 * s
        y = (r[0][1] + r[1][0]) / s
        z = (r[0][2] + r[2][0]) / s
    elif r[1][1] > r[2][2]:
        s = math.sqrt(1.0 + r[1][1] - r[0][0] - r[2][2]) * 2.0
        w = (r[0][2] - r[2][0]) / s
        x = (r[0][1] + r[1][0]) / s
        y = 0.25 * s
        z = (r[1][2] + r[2][1]) / s
    else:
        s = math.sqrt(1.0 + r[2][2] - r[0][0] - r[1][1]) * 2.0
        w = (r[1][0] - r[0][1]) / s
        x = (r[0][2] + r[2][0]) / s
        y = (r[1][2] + r[2][1]) / s
        z = 0.25 * s
    return tuple(_norm([x, y, z, w]))


def blender_world_to_gltf_pose(matrix_world):
    """Blender camera world matrix (4x4, Z-up) -> (position, quaternion xyzw) in
    the glTF Y-up world. Scale is stripped; the camera's local frame is the same
    in both (looks -Z, up +Y), so only the world axes are swapped:
    (x, y, z) -> (x, z, -y)."""
    m = matrix_world
    cols = [_norm([m[0][j], m[1][j], m[2][j]]) for j in range(3)]
    rot = [[cols[j][i] for j in range(3)] for i in range(3)]  # rot[row][col]
    c = [[1, 0, 0], [0, 0, 1], [0, -1, 0]]  # Blender->glTF world axes, on the left
    gl = [[sum(c[i][k] * rot[k][j] for k in range(3)) for j in range(3)]
          for i in range(3)]
    pos = (m[0][3], m[2][3], -m[1][3])
    return pos, _matrix_to_quat(gl)


def vertical_fov_deg(lens, sensor_width, sensor_height, sensor_fit, res_x, res_y,
                     pixel_aspect_x=1.0, pixel_aspect_y=1.0):
    """Vertical FOV (degrees) of a Blender perspective camera, honoring
    sensor_fit the way Blender's BKE_camera_sensor_fit does."""
    aspect = (res_x * pixel_aspect_x) / float(res_y * pixel_aspect_y)
    fit = sensor_fit
    if fit == "AUTO":
        fit = "HORIZONTAL" if aspect >= 1.0 else "VERTICAL_AUTO"
    if fit == "HORIZONTAL":
        half_h = math.atan(sensor_width / (2.0 * lens))
        return math.degrees(2.0 * math.atan(math.tan(half_h) / aspect))
    # explicit VERTICAL uses sensor_height; AUTO in portrait uses sensor_width
    sensor = sensor_width if fit == "VERTICAL_AUTO" else sensor_height
    return math.degrees(2.0 * math.atan(sensor / (2.0 * lens)))


def camera_record(cam, render, source):
    """camera.json payload for camera object `cam` as rendered with `render`
    settings (scene.render). `source` is "model" or "fallback"."""
    d = cam.data
    res_x, res_y = int(render.resolution_x), int(render.resolution_y)
    pax, pay = float(render.pixel_aspect_x), float(render.pixel_aspect_y)
    pos, quat = blender_world_to_gltf_pose(cam.matrix_world)
    ctype = str(d.type)
    fov = None
    if ctype == "PERSP":
        fov = vertical_fov_deg(d.lens, d.sensor_width, d.sensor_height,
                               str(d.sensor_fit), res_x, res_y, pax, pay)
    return {
        "version": CAMERA_SIDECAR_VERSION,
        "source": source,
        "type": ctype,
        "position": list(pos),
        "quaternion": list(quat),
        "rotation_convention": "gltf-y-up quaternion [x,y,z,w]; camera looks -Z, up +Y",
        "fov_y_deg": fov,
        "lens": float(d.lens),
        "sensor_width": float(d.sensor_width),
        "sensor_height": float(d.sensor_height),
        "sensor_fit": str(d.sensor_fit),
        "shift_x": float(d.shift_x),
        "shift_y": float(d.shift_y),
        "ortho_scale": float(d.ortho_scale),
        "clip_start": float(d.clip_start),
        "clip_end": float(d.clip_end),
        "resolution": [res_x, res_y],
        "pixel_aspect": [pax, pay],
        "aspect": (res_x * pax) / float(res_y * pay),
    }


def make_track_camera(name, location, target):
    """Link a new camera at `location` looking at `target` into the active scene.
    Needs bpy, so it imports lazily; the pure functions above stay importable."""
    import bpy
    from mathutils import Vector
    cam_data = bpy.data.cameras.new(name)
    cam = bpy.data.objects.new(name, cam_data)
    bpy.context.scene.collection.objects.link(cam)
    cam.location = location
    cam.rotation_euler = (Vector(target) - Vector(location)).to_track_quat(
        "-Z", "Y").to_euler()
    bpy.context.view_layer.update()  # matrix_world is read right away by camera_record
    return cam
