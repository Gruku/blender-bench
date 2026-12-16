"""Pure lighting-rig serialization for Blender-Bench capture.

NO bpy / mathutils imports (only stdlib ``math``), for two reasons: it is
unit-testable outside Blender, and it is bundled verbatim into the capture
source that the harness exec()s INSIDE Blender (see capture.build_capture_source
and oneshot_exec._run_capture, which prepend this file's text before
capture_bpy.py). The capture layer passes duck-typed bpy datablocks straight in:

  * a light  = a bpy Object  -> ``.name``, ``.data``, ``.matrix_world``
  * a world  = a bpy World   -> ``.use_nodes``, ``.color``, ``.node_tree``
  * a material = a bpy Material -> ``.name``, ``.use_nodes``, ``.node_tree``

Tests pass fakes exposing the same shape. glTF drops most of this (area lights,
world/HDRI, emissives), which is why the web viewer's SCENE-LIGHTS mode needs
this sidecar to honestly relight the model's scene.

Blender-unit semantics the viewer-side consumer MUST know:
  * ``energy``: POINT / SPOT / AREA are radiant power in WATTS; SUN is
    irradiance in W/m^2 — a different scale, so never compare a sun's energy to
    a point light's.
  * ``color``: linear RGB in 0..1 (not sRGB / gamma-encoded).
  * ``direction``: unit vector the light points ALONG in world space (Blender's
    local -Z rotated by the object's world matrix). Meaningful for SUN / SPOT /
    AREA facing; emitted for POINT too but physically irrelevant there.
  * ``location``: world-space translation, in metres.
  * ``spot_size`` and the sun ``angle`` are RADIANS; area ``size`` / ``size_y``
    are metres.
  * ``world.strength`` multiplies the background ``color`` (a Background node's
    Strength input); with an ``env_image`` the color is a fallback tint only.
"""
import math

SCHEMA_VERSION = 1


def _vec3(value):
    """First three components of a color/vector-ish value as plain floats.
    Handles bpy Color/Vector (len 3) and RGBA socket defaults (len 4)."""
    seq = list(value)
    while len(seq) < 3:
        seq.append(0.0)
    return [float(seq[0]), float(seq[1]), float(seq[2])]


def _matrix_location(m):
    """World translation from a 4x4 row-major matrix (column 3)."""
    return [float(m[0][3]), float(m[1][3]), float(m[2][3])]


def _matrix_direction(m):
    """Unit world -Z of a 4x4 row-major matrix (negated column 2): the axis a
    Blender light points along. Degenerate matrices fall back to straight-down."""
    x, y, z = -float(m[0][2]), -float(m[1][2]), -float(m[2][2])
    length = math.sqrt(x * x + y * y + z * z)
    if length < 1e-9:
        return [0.0, 0.0, -1.0]
    return [x / length, y / length, z / length]


def light_entry(light):
    """One light object -> JSON-ready dict. ``light.data`` carries the kind
    (POINT/SUN/SPOT/AREA) and per-type specifics; the transform comes from the
    object's world matrix so parented lights serialize correctly."""
    data = light.data
    ltype = getattr(data, "type", "POINT")
    entry = {
        "name": light.name,
        "type": ltype,
        "location": _matrix_location(light.matrix_world),
        "direction": _matrix_direction(light.matrix_world),
        "color": _vec3(getattr(data, "color", (1.0, 1.0, 1.0))),
        "energy": float(getattr(data, "energy", 0.0)),
    }
    if ltype == "AREA":
        size = float(getattr(data, "size", 0.0))
        entry["shape"] = getattr(data, "shape", "SQUARE")
        entry["size"] = size
        # size_y only drives RECTANGLE/ELLIPSE; Blender mirrors size for the
        # square shapes, so fall back to size to keep the field always present.
        entry["size_y"] = float(getattr(data, "size_y", size))
    elif ltype == "SPOT":
        entry["spot_size"] = float(getattr(data, "spot_size", 0.0))
        entry["spot_blend"] = float(getattr(data, "spot_blend", 0.0))
    elif ltype == "SUN":
        entry["angle"] = float(getattr(data, "angle", 0.0))
    return entry


def _get_input(node, name):
    for sock in getattr(node, "inputs", []):
        if getattr(sock, "name", None) == name:
            return sock
    return None


def _input_color(node, *names):
    for name in names:
        sock = _get_input(node, name)
        if sock is not None:
            return _vec3(sock.default_value)
    return [0.0, 0.0, 0.0]


def _input_value(node, name, default=0.0):
    sock = _get_input(node, name)
    if sock is None:
        return default
    try:
        return float(sock.default_value)
    except (TypeError, ValueError):
        return default


def _find_node(node_tree, node_type):
    for node in getattr(node_tree, "nodes", []):
        if getattr(node, "type", None) == node_type:
            return node
    return None


def _linked_from(node_tree, node, input_name):
    """from_node of the link feeding ``node``'s named input, or None."""
    for link in getattr(node_tree, "links", []):
        if link.to_node is node and getattr(link.to_socket, "name", None) == input_name:
            return link.from_node
    return None


def _linked_sources(node_tree, node):
    """from_nodes of every link feeding any input of ``node``."""
    return [link.from_node for link in getattr(node_tree, "links", [])
            if link.to_node is node]


_MIX_SHADERS = ("MIX_SHADER", "ADD_SHADER")


def _trace_emission(node_tree, node, depth=0):
    """Follow the surface shader graph looking for emission. Returns
    ``{"color", "strength"}`` for the first emission reached through Emission
    nodes, emissive Principled BSDFs, or Mix/Add shader branches ("mixes
    strongly with Emission"), else None. Depth-bounded against cycles."""
    if node is None or depth > 8:
        return None
    ntype = getattr(node, "type", "")
    if ntype == "EMISSION":
        return {"color": _input_color(node, "Color"),
                "strength": _input_value(node, "Strength", 1.0)}
    if ntype == "BSDF_PRINCIPLED":
        strength = _input_value(node, "Emission Strength", 0.0)
        if strength > 0.0:
            color = _input_color(node, "Emission Color", "Emission")
            if any(c > 0.0 for c in color):
                return {"color": color, "strength": strength}
        return None
    if ntype in _MIX_SHADERS:
        for src in _linked_sources(node_tree, node):
            found = _trace_emission(node_tree, src, depth + 1)
            if found is not None:
                return found
    return None


def _material_emission(node_tree):
    out_node = _find_node(node_tree, "OUTPUT_MATERIAL")
    if out_node is None:
        return None
    surface = _linked_from(node_tree, out_node, "Surface")
    if surface is None:
        return None
    return _trace_emission(node_tree, surface, 0)


def emissive_entries(materials, material_users):
    """Materials whose surface output is (or mixes strongly with) Emission.
    Best effort: a material without a node tree is skipped, not an error."""
    out = []
    for mat in materials:
        if not getattr(mat, "use_nodes", False):
            continue
        node_tree = getattr(mat, "node_tree", None)
        if node_tree is None:
            continue
        emission = _material_emission(node_tree)
        if emission is None:
            continue
        out.append({
            "name": mat.name,
            "color": emission["color"],
            "strength": emission["strength"],
            "objects": list(material_users.get(mat.name, [])),
        })
    return out


def _world_has_node_setup(node_tree):
    """True when the world is more than a plain Background color: an environment
    /sky/image texture, extra nodes beyond the default Background->Output pair,
    or a Background whose inputs are driven by links."""
    nodes = list(getattr(node_tree, "nodes", []))
    if any(getattr(n, "type", "") in ("TEX_ENVIRONMENT", "TEX_SKY", "TEX_IMAGE")
           for n in nodes):
        return True
    if len(nodes) > 2:
        return True
    background = _find_node(node_tree, "BACKGROUND")
    if background is not None and _linked_sources(node_tree, background):
        return True
    return False


def world_entry(world):
    """World background -> JSON-ready dict, or None when the scene has no world.
    Reads the Background node's Color+Strength when node-based, else the flat
    ``world.color``; flags a non-trivial node graph and names any env image."""
    if world is None:
        return None
    entry = {"color": [0.0, 0.0, 0.0], "strength": 1.0,
             "has_node_setup": False, "env_image": None}
    node_tree = getattr(world, "node_tree", None)
    if getattr(world, "use_nodes", False) and node_tree is not None:
        background = _find_node(node_tree, "BACKGROUND")
        if background is not None:
            entry["color"] = _input_color(background, "Color")
            entry["strength"] = _input_value(background, "Strength", 1.0)
        env = _find_node(node_tree, "TEX_ENVIRONMENT")
        image = getattr(env, "image", None) if env is not None else None
        if image is not None:
            entry["env_image"] = getattr(image, "name", None)
        entry["has_node_setup"] = _world_has_node_setup(node_tree)
    else:
        entry["color"] = _vec3(getattr(world, "color", (0.0, 0.0, 0.0)))
    return entry


def collect_lighting(lights, world, materials, material_users=None, *,
                     schema_version=SCHEMA_VERSION):
    """Assemble the full lighting sidecar from duck-typed bpy datablocks.
    ``material_users`` maps material name -> list of object names using it."""
    material_users = material_users or {}
    return {
        "schema_version": schema_version,
        "lights": [light_entry(light) for light in lights],
        "world": world_entry(world),
        "emissive_materials": emissive_entries(materials, material_users),
    }
