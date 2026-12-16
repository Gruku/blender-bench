"""Unit tests for the pure lighting-rig serializer (blenderbench.blender.lighting).

Everything here runs OUTSIDE Blender: the collectors are fed duck-typed fakes
that mimic the bpy datablocks capture_bpy passes in (light objects, a world,
material node trees). No bpy / mathutils import anywhere.
"""
from blenderbench.blender.lighting import (
    SCHEMA_VERSION,
    collect_lighting,
    emissive_entries,
    light_entry,
    world_entry,
)


# --- fakes -----------------------------------------------------------------

class FakeData:
    def __init__(self, **kw):
        self.__dict__.update(kw)


class FakeLight:
    def __init__(self, name, matrix, **data):
        self.name = name
        self.matrix_world = matrix
        self.data = FakeData(**data)


def identity():
    return [[1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0]]


def matrix(loc=(0.0, 0.0, 0.0), col2=(0.0, 0.0, 1.0)):
    """4x4 with translation `loc` and local-Z world image `col2` (column 2)."""
    m = identity()
    m[0][3], m[1][3], m[2][3] = loc
    m[0][2], m[1][2], m[2][2] = col2
    return m


class FakeSocket:
    def __init__(self, name, default_value):
        self.name = name
        self.default_value = default_value


class FakeNode:
    def __init__(self, ntype, inputs=None, image=None):
        self.type = ntype
        self.inputs = inputs or []
        if image is not None:
            self.image = image


class FakeLink:
    def __init__(self, from_node, to_node, to_socket_name):
        self.from_node = from_node
        self.to_node = to_node
        self.to_socket = FakeSocket(to_socket_name, None)


class FakeTree:
    def __init__(self, nodes, links):
        self.nodes = nodes
        self.links = links


class FakeMaterial:
    def __init__(self, name, use_nodes=True, node_tree=None):
        self.name = name
        self.use_nodes = use_nodes
        self.node_tree = node_tree


class FakeWorld:
    def __init__(self, use_nodes=False, color=(0.0, 0.0, 0.0), node_tree=None):
        self.use_nodes = use_nodes
        self.color = color
        self.node_tree = node_tree


class FakeImage:
    def __init__(self, name):
        self.name = name


# --- lights ----------------------------------------------------------------

def test_point_light_location_and_energy():
    entry = light_entry(FakeLight("Lamp", matrix(loc=(1.0, 2.0, 3.0)),
                                  type="POINT", color=(1.0, 0.5, 0.25), energy=100.0))
    assert entry["type"] == "POINT"
    assert entry["name"] == "Lamp"
    assert entry["location"] == [1.0, 2.0, 3.0]
    assert entry["color"] == [1.0, 0.5, 0.25]
    assert entry["energy"] == 100.0
    # no type-specific keys for a point light
    assert "shape" not in entry and "spot_size" not in entry and "angle" not in entry


def test_sun_direction_normalized_and_angle():
    # local -Z pointing to world +X: column 2 = (-1,0,0) -> direction (1,0,0)
    entry = light_entry(FakeLight("Sun", matrix(col2=(-2.0, 0.0, 0.0)),
                                  type="SUN", color=(1.0, 1.0, 1.0),
                                  energy=4.0, angle=0.009))
    assert entry["type"] == "SUN"
    assert entry["direction"] == [1.0, 0.0, 0.0]
    assert entry["angle"] == 0.009


def test_area_light_shape_and_sizes():
    entry = light_entry(FakeLight("Key", identity(), type="AREA",
                                  color=(1.0, 1.0, 1.0), energy=500.0,
                                  shape="RECTANGLE", size=2.0, size_y=0.5))
    assert entry["shape"] == "RECTANGLE"
    assert entry["size"] == 2.0
    assert entry["size_y"] == 0.5


def test_area_size_y_defaults_to_size():
    entry = light_entry(FakeLight("Sq", identity(), type="AREA",
                                  color=(1.0, 1.0, 1.0), energy=10.0,
                                  shape="SQUARE", size=1.5))
    assert entry["size_y"] == 1.5


def test_spot_size_and_blend():
    entry = light_entry(FakeLight("Spot", identity(), type="SPOT",
                                  color=(1.0, 1.0, 1.0), energy=200.0,
                                  spot_size=0.7, spot_blend=0.15))
    assert entry["spot_size"] == 0.7
    assert entry["spot_blend"] == 0.15


def test_degenerate_matrix_direction_falls_back_down():
    entry = light_entry(FakeLight("L", matrix(col2=(0.0, 0.0, 0.0)),
                                  type="POINT", color=(1.0, 1.0, 1.0), energy=1.0))
    assert entry["direction"] == [0.0, 0.0, -1.0]


# --- world -----------------------------------------------------------------

def test_world_none():
    assert world_entry(None) is None


def test_world_flat_color_no_nodes():
    w = FakeWorld(use_nodes=False, color=(0.1, 0.2, 0.3))
    entry = world_entry(w)
    assert entry["color"] == [0.1, 0.2, 0.3]
    assert entry["strength"] == 1.0
    assert entry["has_node_setup"] is False
    assert entry["env_image"] is None


def test_world_background_node_color_and_strength():
    bg = FakeNode("BACKGROUND", inputs=[
        FakeSocket("Color", (0.8, 0.8, 0.9, 1.0)),
        FakeSocket("Strength", 2.5),
    ])
    out = FakeNode("OUTPUT_WORLD")
    tree = FakeTree([bg, out], [FakeLink(bg, out, "Surface")])
    entry = world_entry(FakeWorld(use_nodes=True, node_tree=tree))
    assert entry["color"] == [0.8, 0.8, 0.9]
    assert entry["strength"] == 2.5
    # bare Background -> Output pair (2 nodes, no env) is trivial
    assert entry["has_node_setup"] is False


def test_world_env_texture_sets_flag_and_image():
    env = FakeNode("TEX_ENVIRONMENT", image=FakeImage("studio.hdr"))
    bg = FakeNode("BACKGROUND", inputs=[
        FakeSocket("Color", (1.0, 1.0, 1.0, 1.0)),
        FakeSocket("Strength", 1.0),
    ])
    out = FakeNode("OUTPUT_WORLD")
    tree = FakeTree([env, bg, out],
                    [FakeLink(env, bg, "Color"), FakeLink(bg, out, "Surface")])
    entry = world_entry(FakeWorld(use_nodes=True, node_tree=tree))
    assert entry["has_node_setup"] is True
    assert entry["env_image"] == "studio.hdr"


def test_world_extra_nodes_is_non_trivial():
    bg = FakeNode("BACKGROUND", inputs=[FakeSocket("Strength", 1.0)])
    out = FakeNode("OUTPUT_WORLD")
    mapping = FakeNode("MAPPING")
    tree = FakeTree([bg, out, mapping], [])
    entry = world_entry(FakeWorld(use_nodes=True, node_tree=tree))
    assert entry["has_node_setup"] is True


# --- emissive materials ----------------------------------------------------

def _emission_material(name, color, strength):
    em = FakeNode("EMISSION", inputs=[
        FakeSocket("Color", tuple(color) + (1.0,)),
        FakeSocket("Strength", strength),
    ])
    out = FakeNode("OUTPUT_MATERIAL")
    tree = FakeTree([em, out], [FakeLink(em, out, "Surface")])
    return FakeMaterial(name, use_nodes=True, node_tree=tree)


def test_emission_node_detected():
    mat = _emission_material("Glow", (1.0, 0.2, 0.0), 5.0)
    entries = emissive_entries([mat], {"Glow": ["Sign", "Bulb"]})
    assert len(entries) == 1
    e = entries[0]
    assert e["name"] == "Glow"
    assert e["color"] == [1.0, 0.2, 0.0]
    assert e["strength"] == 5.0
    assert e["objects"] == ["Sign", "Bulb"]


def test_principled_with_emission_strength_detected():
    node = FakeNode("BSDF_PRINCIPLED", inputs=[
        FakeSocket("Emission Color", (0.0, 1.0, 0.0, 1.0)),
        FakeSocket("Emission Strength", 3.0),
    ])
    out = FakeNode("OUTPUT_MATERIAL")
    tree = FakeTree([node, out], [FakeLink(node, out, "Surface")])
    mat = FakeMaterial("Emitter", use_nodes=True, node_tree=tree)
    entries = emissive_entries([mat], {})
    assert len(entries) == 1
    assert entries[0]["strength"] == 3.0
    assert entries[0]["objects"] == []


def test_principled_zero_emission_not_detected():
    node = FakeNode("BSDF_PRINCIPLED", inputs=[
        FakeSocket("Emission Color", (1.0, 1.0, 1.0, 1.0)),
        FakeSocket("Emission Strength", 0.0),
    ])
    out = FakeNode("OUTPUT_MATERIAL")
    tree = FakeTree([node, out], [FakeLink(node, out, "Surface")])
    mat = FakeMaterial("Plastic", use_nodes=True, node_tree=tree)
    assert emissive_entries([mat], {}) == []


def test_principled_black_emission_color_not_detected():
    node = FakeNode("BSDF_PRINCIPLED", inputs=[
        FakeSocket("Emission Color", (0.0, 0.0, 0.0, 1.0)),
        FakeSocket("Emission Strength", 4.0),
    ])
    out = FakeNode("OUTPUT_MATERIAL")
    tree = FakeTree([node, out], [FakeLink(node, out, "Surface")])
    mat = FakeMaterial("BlackEmit", use_nodes=True, node_tree=tree)
    assert emissive_entries([mat], {}) == []


def test_mix_shader_with_emission_branch_detected():
    em = FakeNode("EMISSION", inputs=[
        FakeSocket("Color", (0.9, 0.9, 0.1, 1.0)),
        FakeSocket("Strength", 2.0),
    ])
    diffuse = FakeNode("BSDF_DIFFUSE", inputs=[FakeSocket("Color", (0.2, 0.2, 0.2, 1.0))])
    mix = FakeNode("MIX_SHADER")
    out = FakeNode("OUTPUT_MATERIAL")
    tree = FakeTree(
        [em, diffuse, mix, out],
        [FakeLink(diffuse, mix, "Shader"),
         FakeLink(em, mix, "Shader"),
         FakeLink(mix, out, "Surface")],
    )
    mat = FakeMaterial("MixGlow", use_nodes=True, node_tree=tree)
    entries = emissive_entries([mat], {})
    assert len(entries) == 1
    assert entries[0]["color"] == [0.9, 0.9, 0.1]


def test_diffuse_only_not_detected():
    diffuse = FakeNode("BSDF_DIFFUSE", inputs=[FakeSocket("Color", (0.5, 0.5, 0.5, 1.0))])
    out = FakeNode("OUTPUT_MATERIAL")
    tree = FakeTree([diffuse, out], [FakeLink(diffuse, out, "Surface")])
    mat = FakeMaterial("Matte", use_nodes=True, node_tree=tree)
    assert emissive_entries([mat], {}) == []


def test_material_without_nodes_skipped():
    mat = FakeMaterial("Legacy", use_nodes=False, node_tree=None)
    assert emissive_entries([mat], {}) == []


def test_material_no_output_node_skipped():
    em = FakeNode("EMISSION", inputs=[FakeSocket("Strength", 5.0)])
    tree = FakeTree([em], [])  # emission exists but nothing reaches an output
    mat = FakeMaterial("Orphan", use_nodes=True, node_tree=tree)
    assert emissive_entries([mat], {}) == []


# --- top-level assembly ----------------------------------------------------

def test_collect_lighting_shape():
    light = FakeLight("Sun", identity(), type="SUN",
                      color=(1.0, 1.0, 1.0), energy=3.0, angle=0.5)
    world = FakeWorld(use_nodes=False, color=(0.05, 0.05, 0.05))
    mat = _emission_material("Glow", (1.0, 1.0, 1.0), 2.0)
    out = collect_lighting([light], world, [mat], {"Glow": ["Cube"]})
    assert out["schema_version"] == SCHEMA_VERSION
    assert len(out["lights"]) == 1 and out["lights"][0]["type"] == "SUN"
    assert out["world"]["color"] == [0.05, 0.05, 0.05]
    assert out["emissive_materials"][0]["objects"] == ["Cube"]


def test_collect_lighting_empty_scene():
    out = collect_lighting([], None, [], {})
    assert out == {"schema_version": SCHEMA_VERSION, "lights": [],
                   "world": None, "emissive_materials": []}
