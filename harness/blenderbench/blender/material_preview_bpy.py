"""Build a web-preview GLB by baking Blender-only procedural materials.

Run inside Blender, after opening a source ``scene.blend``::

    blender --factory-startup --background scene.blend \
      --python material_preview_bpy.py -- \
      --output scene.preview.glb --report material-preview.json

The source .blend is never saved.  The script mutates only the in-memory scene,
consolidates single-material meshes that share a procedural material, bakes the
evaluated Principled inputs to image textures, and exports a glTF-safe derivative.
The direct ``scene.glb`` remains the auditable raw exporter result.

Multi-material meshes (e.g. a Terrain carrying Grass+Mud) are split in-memory into
per-material parts before consolidation, so their materials bake like any other.
Their per-object Generated/Object coordinates are frozen from the *original* mesh
bounds before the split, keeping procedural mappings faithful.  The split — like the
join — only exists in this unsaved presentation derivative; the source .blend and the
raw ``scene.glb`` are untouched.  Splits are recorded in the report's
``objects_split`` section.
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
import time
import traceback
from pathlib import Path

import bpy

# Shared GLB writer (whole scene, or only the glb-deliverable `export` collection).
_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.append(_HERE)
from glb_export import glb_export, glb_export_objects, glb_find_export_collection  # noqa: E402

# Collection mode (glb-deliverable runs): pointers of the objects the preview may convert,
# split, join and bake, i.e. the export collection plus its instance sources; None means
# the whole scene. Objects outside stay in the scene untouched, because exported objects
# can depend on them (boolean cutters, modifier/constraint/driver targets).
_SCOPE = None
# The export collection's own objects: a join keeps one of them active, so the joined
# result stays inside the collection the GLB is written from.
_SCOPE_DIRECT = None


def _in_scope(obj) -> bool:
    return _SCOPE is None or obj.as_pointer() in _SCOPE


GENERATED_ATTR = "_bb_preview_generated"
OBJECT_ATTR = "_bb_preview_object"
BAKE_UV = "BB_PreviewUV"

# Procedural nodes whose unconnected Vector input uses generated coordinates in
# Blender.  Once objects are joined their generated bounds change, so the input is
# made explicit through GENERATED_ATTR before consolidation.
PROCEDURAL_VECTOR_NODES = {
    "ShaderNodeTexBrick",
    "ShaderNodeTexChecker",
    "ShaderNodeTexGradient",
    "ShaderNodeTexMagic",
    "ShaderNodeTexMusgrave",  # older scenes opened by newer Blender
    "ShaderNodeTexNoise",
    "ShaderNodeTexVoronoi",
    "ShaderNodeTexWave",
    "ShaderNodeTexWhiteNoise",
}

# Principled channels that glTF can carry as textures.  Normal needs Blender's
# tangent-space normal bake; the remaining sockets can be evaluated exactly by
# temporarily routing them through an Emission shader and baking EMIT.
COLOR_CHANNELS = {
    "Base Color": ("base_color", "sRGB"),
    "Metallic": ("metallic", "Non-Color"),
    "Roughness": ("roughness", "Non-Color"),
    "Emission Color": ("emission", "sRGB"),
    "Alpha": ("alpha", "Non-Color"),
}

# Constant Principled values worth retaining in the simplified material.  Missing
# sockets are normal across Blender versions and are ignored.
PASSTHROUGH_INPUTS = (
    "Base Color",
    "Metallic",
    "Roughness",
    "IOR",
    "Alpha",
    "Emission Color",
    "Emission Strength",
    "Coat Weight",
    "Coat Roughness",
    "Transmission Weight",
    "Subsurface Weight",
    "Specular IOR Level",
)


def _log(message: str) -> None:
    print("[material-preview] " + message, flush=True)


def _principled(material):
    if not material.use_nodes or material.node_tree is None:
        return None
    return next(
        (node for node in material.node_tree.nodes
         if node.bl_idname == "ShaderNodeBsdfPrincipled"),
        None,
    )


def _active_output(material):
    outputs = [
        node for node in material.node_tree.nodes
        if node.bl_idname == "ShaderNodeOutputMaterial"
    ]
    return next((node for node in outputs if node.is_active_output), outputs[0] if outputs else None)


def _needs_bake(material) -> bool:
    principled = _principled(material)
    if principled is None:
        return False
    normal = principled.inputs.get("Normal")
    if normal is not None and normal.is_linked:
        return True
    return any(
        principled.inputs.get(name) is not None
        and principled.inputs[name].is_linked
        and principled.inputs[name].links[0].from_node.bl_idname != "ShaderNodeTexImage"
        for name in COLOR_CHANNELS
    )


def _convert_material_users_to_mesh(material) -> None:
    """Apply Blender's export-time conversion before UV generation and baking."""
    convertible = {"CURVE", "SURFACE", "FONT", "META"}
    for obj in list(bpy.context.scene.objects):
        if obj.type not in convertible or not _in_scope(obj):
            continue
        if not any(slot.material == material for slot in obj.material_slots):
            continue
        bpy.ops.object.select_all(action="DESELECT")
        obj.hide_set(False)
        obj.hide_viewport = False
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.convert(target="MESH")


def _used_face_materials(obj) -> set:
    # Material slots alone are not assignment: models sometimes leave an
    # intended material in an unused slot while faces point at an empty one.
    # Baking that material onto the object would conceal an evaluator error.
    used = set()
    for poly in obj.data.polygons:
        index = poly.material_index
        used.add(
            obj.material_slots[index].material
            if index < len(obj.material_slots)
            else None
        )
    return used


def _material_objects(material):
    _convert_material_users_to_mesh(material)
    single = []
    multi = []
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH" or not _in_scope(obj):
            continue
        used = _used_face_materials(obj)
        if material not in used:
            continue
        if used == {material}:
            single.append(obj)
        else:
            multi.append(obj)
    return single, multi


def _ensure_object_mode() -> None:
    active = bpy.context.view_layer.objects.active
    try:
        if active is not None and active.mode != "OBJECT":
            bpy.ops.object.mode_set(mode="OBJECT")
    except Exception:
        # Runs inside `finally`: raising here would mask the error that left
        # edit mode behind. The bake loop re-checks mode before each material.
        pass


def _split_multi_material_users(candidates) -> tuple[list[dict], list[dict]]:
    """Separate meshes whose faces use several materials into per-material parts.

    Runs before consolidation so every candidate material ends up with plain
    single-material users. Coordinates are frozen from the unsplit mesh first:
    Generated bounds change when a mesh is split, and the preview must keep the
    original object's procedural mapping.

    Each object splits independently: one failure records an error entry and
    leaves only that object's materials on the multi-user skip path, and edit
    mode is always unwound so a failed split cannot poison later bakes.
    """
    candidate_set = set(candidates)
    for material in candidates:
        _convert_material_users_to_mesh(material)
    splits = []
    errors = []
    for obj in list(bpy.context.scene.objects):
        if obj.type != "MESH" or not _in_scope(obj):
            continue
        used = _used_face_materials(obj)
        if len(used) < 2 or not (used & candidate_set):
            continue
        source_name = obj.name
        # select_set / active-object assignment raise on objects excluded from
        # the active view layer; those cannot be baked either, so leave their
        # materials to the skip path with an explicit reason.
        if source_name not in bpy.context.view_layer.objects:
            errors.append({
                "object": source_name,
                "error": "multi-material split skipped: object is not in "
                         "the active view layer",
            })
            continue
        try:
            _store_original_coordinates(obj)
            bpy.ops.object.select_all(action="DESELECT")
            obj.hide_set(False)
            obj.hide_viewport = False
            obj.hide_render = False
            obj.select_set(True)
            bpy.context.view_layer.objects.active = obj
            try:
                bpy.ops.object.mode_set(mode="EDIT")
                bpy.ops.mesh.select_all(action="SELECT")
                bpy.ops.mesh.separate(type="MATERIAL")
            finally:
                _ensure_object_mode()
            parts = list(bpy.context.selected_objects)
            if _SCOPE is not None:
                in_direct = _SCOPE_DIRECT is not None and obj.as_pointer() in _SCOPE_DIRECT
                for part in parts:
                    _SCOPE.add(part.as_pointer())
                    if in_direct:
                        _SCOPE_DIRECT.add(part.as_pointer())
            splits.append({
                "object": source_name,
                "parts": len(parts),
                "materials": sorted(
                    mat.name for mat in used if mat is not None),
            })
            _log(f"split {source_name} into {len(parts)} per-material parts")
        except Exception as exc:
            errors.append({
                "object": source_name,
                "error": f"multi-material split failed: {exc}",
                "traceback": traceback.format_exc(),
            })
            _log(f"split failed for {source_name}: {exc}")
    return splits, errors


def _ensure_vector_attribute(mesh, name: str, values) -> None:
    old = mesh.attributes.get(name)
    if old is not None:
        mesh.attributes.remove(old)
    attr = mesh.attributes.new(name=name, type="FLOAT_VECTOR", domain="POINT")
    flat = [component for value in values for component in value]
    attr.data.foreach_set("vector", flat)


def _store_original_coordinates(obj) -> None:
    # Parts separated from a multi-material mesh already carry coordinates frozen
    # from the unsplit mesh; recomputing them here from the part's own (smaller)
    # bounds would shift every procedural mapping.
    if (obj.data.attributes.get(GENERATED_ATTR) is not None
            and obj.data.attributes.get(OBJECT_ATTR) is not None):
        return
    # A shared mesh can be used by objects with different transforms/bounds.  Make
    # it local before recording object-specific Generated/Object coordinates.
    if obj.data.users > 1:
        obj.data = obj.data.copy()
    mesh = obj.data
    coords = [vertex.co.copy() for vertex in mesh.vertices]
    if not coords:
        return
    lo = [min(co[axis] for co in coords) for axis in range(3)]
    hi = [max(co[axis] for co in coords) for axis in range(3)]
    size = [hi[axis] - lo[axis] for axis in range(3)]
    generated = [
        tuple((co[axis] - lo[axis]) / size[axis] if size[axis] > 1e-12 else 0.0
              for axis in range(3))
        for co in coords
    ]
    _ensure_vector_attribute(mesh, GENERATED_ATTR, generated)
    _ensure_vector_attribute(mesh, OBJECT_ATTR, [tuple(co) for co in coords])


def _attribute_node(material, name: str):
    node = material.node_tree.nodes.new("ShaderNodeAttribute")
    node.attribute_name = name
    node.label = "Preview source coordinates"
    return node


def _freeze_coordinate_inputs(material) -> None:
    """Replace context-dependent generated/object coordinates with attributes."""
    tree = material.node_tree
    generated = _attribute_node(material, GENERATED_ATTR)
    object_co = _attribute_node(material, OBJECT_ATTR)

    for node in list(tree.nodes):
        if node.bl_idname == "ShaderNodeTexCoord":
            for output_name, attr_node in (("Generated", generated), ("Object", object_co)):
                output = node.outputs.get(output_name)
                if output is None:
                    continue
                for link in list(output.links):
                    to_socket = link.to_socket
                    tree.links.remove(link)
                    tree.links.new(attr_node.outputs["Vector"], to_socket)

    for node in list(tree.nodes):
        if node.bl_idname not in PROCEDURAL_VECTOR_NODES:
            continue
        vector = node.inputs.get("Vector")
        if vector is not None and not vector.is_linked:
            tree.links.new(generated.outputs["Vector"], vector)


def _join_objects(objects, material):
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        # Baking is a render operation. Eval scenes can keep viewport-visible
        # geometry excluded from authored renders; enable it only in this
        # unsaved presentation derivative so Cycles can evaluate its material.
        obj.hide_render = False
        obj.hide_set(False)
        obj.hide_viewport = False
        obj.select_set(True)
    active = next((obj for obj in objects
                   if _SCOPE_DIRECT is None or obj.as_pointer() in _SCOPE_DIRECT), objects[0])
    bpy.context.view_layer.objects.active = active
    bpy.ops.object.join()
    active.name = "BB_PREVIEW_" + material.name
    # The source objects may all resolve to this material through different slot
    # indices. Normalize only after joining; assignment semantics stay identical
    # while the bake target becomes one predictable slot.
    active.data.materials.clear()
    active.data.materials.append(material)
    for poly in active.data.polygons:
        poly.material_index = 0
    return active


def _smart_unwrap(obj) -> None:
    mesh = obj.data
    uv = mesh.uv_layers.get(BAKE_UV) or mesh.uv_layers.new(name=BAKE_UV)
    mesh.uv_layers.active = uv
    uv.active_render = True
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    # Defaults are intentionally used: the operator signature has changed across
    # Blender versions, while its defaults are stable enough for a preview atlas.
    bpy.ops.uv.smart_project()
    bpy.ops.object.mode_set(mode="OBJECT")


def _copy_default(value):
    try:
        return tuple(value)
    except TypeError:
        return value


def _principled_defaults(principled) -> dict:
    values = {}
    for name in PASSTHROUGH_INPUTS:
        socket = principled.inputs.get(name)
        if socket is not None:
            values[name] = _copy_default(socket.default_value)
    return values


def _new_image(material_name: str, channel: str, resolution: int, color_space: str):
    safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in material_name)
    image = bpy.data.images.new(
        name=f"BB_{safe}_{channel}", width=resolution, height=resolution, alpha=True
    )
    image.file_format = "PNG"
    image.colorspace_settings.name = color_space
    return image


def _activate_image_node(material, image):
    nodes = material.node_tree.nodes
    for node in nodes:
        node.select = False
    image_node = nodes.new("ShaderNodeTexImage")
    image_node.image = image
    image_node.select = True
    nodes.active = image_node
    return image_node


def _bake_socket(material, principled, socket_name: str, image, obj) -> None:
    tree = material.node_tree
    output = _active_output(material)
    if output is None:
        raise RuntimeError("material has no active output")
    surface = output.inputs.get("Surface")
    original_surface = surface.links[0].from_socket if surface and surface.is_linked else None
    source_socket = principled.inputs[socket_name].links[0].from_socket
    emission = tree.nodes.new("ShaderNodeEmission")
    tree.links.new(source_socket, emission.inputs["Color"])
    if surface.is_linked:
        tree.links.remove(surface.links[0])
    tree.links.new(emission.outputs["Emission"], surface)
    try:
        _activate_image_node(material, image)
        bpy.context.view_layer.objects.active = obj
        obj.select_set(True)
        bpy.ops.object.bake(type="EMIT", use_clear=True, margin=4)
    finally:
        if surface.is_linked:
            tree.links.remove(surface.links[0])
        if original_surface is not None:
            tree.links.new(original_surface, surface)
        tree.nodes.remove(emission)
    image.pack()


def _bake_normal(material, image, obj) -> None:
    _activate_image_node(material, image)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.bake(type="NORMAL", normal_space="TANGENT", use_clear=True, margin=4)
    image.pack()


def _simplify_material(material, defaults: dict, images: dict) -> None:
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    nodes.clear()
    output = nodes.new("ShaderNodeOutputMaterial")
    principled = nodes.new("ShaderNodeBsdfPrincipled")
    uv = nodes.new("ShaderNodeUVMap")
    uv.uv_map = BAKE_UV
    links.new(principled.outputs["BSDF"], output.inputs["Surface"])

    for name, value in defaults.items():
        socket = principled.inputs.get(name)
        if socket is not None and name not in images:
            socket.default_value = value

    for socket_name, image in images.items():
        tex = nodes.new("ShaderNodeTexImage")
        tex.image = image
        tex.label = "Baked for GLB preview"
        links.new(uv.outputs["UV"], tex.inputs["Vector"])
        if socket_name == "Normal":
            normal = nodes.new("ShaderNodeNormalMap")
            normal.uv_map = BAKE_UV
            links.new(tex.outputs["Color"], normal.inputs["Color"])
            links.new(normal.outputs["Normal"], principled.inputs["Normal"])
        else:
            target = principled.inputs.get(socket_name)
            if target is not None:
                links.new(tex.outputs["Color"], target)


def _bake_material(material, objects, resolution: int) -> dict:
    started = time.monotonic()
    for obj in objects:
        _store_original_coordinates(obj)
    _freeze_coordinate_inputs(material)
    joined = _join_objects(objects, material)
    _smart_unwrap(joined)

    principled = _principled(material)
    defaults = _principled_defaults(principled)
    images = {}
    channels = []
    for socket_name, (channel, color_space) in COLOR_CHANNELS.items():
        socket = principled.inputs.get(socket_name)
        if socket is None or not socket.is_linked:
            continue
        image = _new_image(material.name, channel, resolution, color_space)
        _bake_socket(material, principled, socket_name, image, joined)
        images[socket_name] = image
        channels.append(channel)

    normal_socket = principled.inputs.get("Normal")
    if normal_socket is not None and normal_socket.is_linked:
        image = _new_image(material.name, "normal", resolution, "Non-Color")
        _bake_normal(material, image, joined)
        images["Normal"] = image
        channels.append("normal")

    _simplify_material(material, defaults, images)
    return {
        "material": material.name,
        "objects_consolidated": len(objects),
        "vertices": len(joined.data.vertices),
        "polygons": len(joined.data.polygons),
        "channels": channels,
        "resolution": resolution,
        "duration_s": round(time.monotonic() - started, 3),
    }


def _glb_summary(path: Path) -> dict:
    with path.open("rb") as handle:
        header = handle.read(12)
        if len(header) != 12 or header[:4] != b"glTF":
            raise ValueError("not a binary glTF file")
        _, _, total_length = struct.unpack("<4sII", header)
        doc = None
        while handle.tell() < total_length:
            chunk_header = handle.read(8)
            if len(chunk_header) != 8:
                break
            length, kind = struct.unpack("<II", chunk_header)
            payload = handle.read(length)
            if kind == 0x4E4F534A:
                doc = json.loads(payload.rstrip(b"\x00 \t\r\n").decode("utf-8"))
                break
    if doc is None:
        raise ValueError("GLB has no JSON chunk")
    textured = 0
    for material in doc.get("materials", []):
        pbr = material.get("pbrMetallicRoughness", {})
        if (
            "baseColorTexture" in pbr
            or "metallicRoughnessTexture" in pbr
            or "normalTexture" in material
            or "emissiveTexture" in material
        ):
            textured += 1
    return {
        "bytes": path.stat().st_size,
        "materials": len(doc.get("materials", [])),
        "textures": len(doc.get("textures", [])),
        "images": len(doc.get("images", [])),
        "textured_materials": textured,
    }


def _original(material):
    """Evaluated objects carry copy-on-write material copies; compare by the original datablock."""
    return getattr(material, "original", None) or material


def _object_materials(obj) -> set:
    """Materials this object's faces use; every slot for non-mesh types (conservative)."""
    slots = [_original(slot.material) for slot in obj.material_slots]
    try:
        if obj.type == "MESH" and obj.data is not None:
            used = set()
            for poly in obj.data.polygons:
                index = poly.material_index
                used.add(slots[index] if index < len(slots) else None)
            return used
    except Exception:
        pass  # unreadable mesh: fall through to the conservative all-slots answer
    return set(slots)


def _materials_in_use() -> set:
    """Materials something renderable uses. Union of three independent views, because each
    alone misses cases: (a) base data of EVERY object (hidden ones still render/export),
    (b) evaluated data (Geometry Nodes / modifier output) per object plus every instance in
    the depsgraph (collection instancers), (c) node-group and modifier references (see
    _referenced_by_node_groups, applied by the caller)."""
    used = set()
    for obj in bpy.data.objects:  # (a) includes eye-hidden, hide_viewport and out-of-scene
        used |= _object_materials(obj)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for obj in bpy.data.objects:  # (b) per object; hidden ones are not in the viewport depsgraph
        try:
            used |= _object_materials(obj.evaluated_get(depsgraph))
        except Exception:
            continue  # not evaluated here; (a) and (c) still cover it
    for inst in depsgraph.object_instances:
        used |= _object_materials(inst.object)
    used.discard(None)
    return used


def _referenced_by_node_groups() -> set:
    """Materials named by any node group (Set Material nodes, Material sockets) or by a
    modifier input; assigned at evaluation time, so never provably unused."""
    refs = set()
    Material = bpy.types.Material
    for group in bpy.data.node_groups:
        for node in group.nodes:
            if isinstance(getattr(node, "material", None), Material):
                refs.add(node.material)
            for sock in node.inputs:
                value = getattr(sock, "default_value", None)
                if isinstance(value, Material):
                    refs.add(value)
    for obj in bpy.data.objects:
        for mod in getattr(obj, "modifiers", []):
            try:
                keys = list(mod.keys())  # NodesModifier inputs; other modifier types have none
            except Exception:
                continue
            for key in keys:
                try:
                    if isinstance(mod[key], Material):
                        refs.add(mod[key])
                except Exception:
                    continue
    return refs


def _drop_unassigned(candidates: list, report: dict) -> list:
    """Drop a material only when provably unused: absent from base data, evaluated data and
    instances, and not referenced by any node group or modifier input. A scene whose only
    procedural material is unused then reports not_needed instead of failed."""
    _ensure_object_mode()
    try:
        keep = _materials_in_use() | _referenced_by_node_groups()
    except Exception as exc:
        _log(f"could not prove materials unused ({exc}); keeping all candidates")
        return candidates
    kept = []
    for material in candidates:
        if material in keep:
            kept.append(material)
        else:
            report["skipped"].append({
                "material": material.name,
                "reason": "material is not assigned to any mesh faces",
                "objects": [],
            })
    return kept


def _scope_to_export_collection(name: str, report: dict) -> str | None:
    """Limit converting, splitting, joining and baking to what the export writes, so a
    join never crosses the collection boundary. Nothing is deleted (see _SCOPE). Returns
    the collection's name, None when it does not exist (whole-scene preview)."""
    global _SCOPE, _SCOPE_DIRECT
    coll = glb_find_export_collection(name)
    if coll is None:
        return None
    _SCOPE = {obj.as_pointer() for obj in glb_export_objects(coll)}
    _SCOPE_DIRECT = {obj.as_pointer() for obj in coll.all_objects}
    report["export_collection"] = coll.name
    return coll.name


def _materials_in_scope() -> set:
    """Materials the in-scope objects use (base and evaluated data, and what their
    collection instances draw); a material used only outside the export is not baked."""
    used = set()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for obj in bpy.data.objects:
        if not _in_scope(obj):
            continue
        used |= _object_materials(obj)
        try:
            used |= _object_materials(obj.evaluated_get(depsgraph))
        except Exception:
            pass
    for inst in depsgraph.object_instances:
        owner = inst.parent if inst.is_instance and inst.parent is not None else inst.object
        if _in_scope(owner.original):
            used |= _object_materials(inst.object)
    used.discard(None)
    return used


def generate(output: Path, report_path: Path | None, resolution: int,
             export_collection: str | None = None) -> dict:
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 1
    scene.render.bake.use_clear = True
    scene.render.bake.margin = 4

    report = {
        "schema_version": 2,
        "status": "running",
        "output": str(output),
        "resolution": resolution,
        "materials": [],
        "objects_split": [],
        "skipped": [],
        "errors": [],
    }
    started = time.monotonic()
    global _SCOPE, _SCOPE_DIRECT
    _SCOPE = _SCOPE_DIRECT = None
    if export_collection:
        export_collection = _scope_to_export_collection(export_collection, report)
    candidates = [material for material in bpy.data.materials if _needs_bake(material)]
    candidates = _drop_unassigned(candidates, report)
    if _SCOPE is not None:
        try:
            in_scope = _materials_in_scope()
            candidates = [m for m in candidates if m in in_scope]
        except Exception as exc:
            _log(f"could not scope materials to the export collection ({exc}); keeping all")
    _log(f"found {len(candidates)} procedural materials")

    # A plain Principled/image-texture scene is already glTF-portable. Record the
    # successful no-op without exporting a duplicate GLB; callers can distinguish
    # this from an actual bake failure and keep serving the evaluator's raw GLB.
    if not candidates:
        report["status"] = "not_needed"
        report["output"] = None
        report["duration_s"] = round(time.monotonic() - started, 3)
        if report_path is not None:
            report_path = report_path.resolve()
            report_path.parent.mkdir(parents=True, exist_ok=True)
            report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
        _log(f"done: not_needed · {report['duration_s']}s")
        return report

    splits, split_errors = _split_multi_material_users(candidates)
    report["objects_split"] = splits
    # Failed splits leave their objects' materials on the multi-user skip path
    # below — degraded to v1 behavior, never a lost preview.
    report["errors"].extend(split_errors)

    for index, material in enumerate(candidates, 1):
        _ensure_object_mode()
        try:
            objects, multi = _material_objects(material)
        except Exception as exc:
            report["errors"].append({
                "material": material.name,
                "error": str(exc),
                "traceback": traceback.format_exc(),
            })
            _log(f"{material.name} user scan failed: {exc}")
            continue
        if multi:
            report["skipped"].append({
                "material": material.name,
                "reason": "material has multi-material users and is not changed",
                "objects": [obj.name for obj in multi],
            })
            # Safety net: only reachable when the split pre-pass failed for this
            # object. The material datablock is shared; simplifying it for
            # otherwise-safe objects would also change these unsupported users.
            continue
        if not objects:
            report["skipped"].append({
                "material": material.name,
                "reason": "material is not assigned to any mesh faces",
                "objects": [],
            })
            continue
        _log(f"[{index}/{len(candidates)}] baking {material.name} ({len(objects)} objects)")
        try:
            report["materials"].append(_bake_material(material, objects, resolution))
        except Exception as exc:
            report["errors"].append({
                "material": material.name,
                "error": str(exc),
                "traceback": traceback.format_exc(),
            })
            _log(f"{material.name} failed: {exc}")

    _log("exporting " + str(output))
    # glb_export applies modifiers (export_apply): the baked preview must match the
    # evaluated geometry the render shows, and the split pre-pass leaves modifiers on.
    glb_export(output, export_collection)
    report["glb"] = _glb_summary(output)
    report["duration_s"] = round(time.monotonic() - started, 3)
    report["status"] = "ok" if report["materials"] and not report["errors"] else "partial"
    if report["glb"]["textures"] == 0:
        report["status"] = "failed"
        report["errors"].append({"error": "preview GLB contains no textures"})
    if report_path is not None:
        report_path = report_path.resolve()
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    _log(
        f"done: {report['status']} · {report['glb']['textures']} textures · "
        f"{report['duration_s']}s"
    )
    return report


def _parse_args(argv) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--resolution", type=int, default=1024)
    parser.add_argument("--export-collection", default=None)
    args = parser.parse_args(argv)
    if args.resolution < 64 or args.resolution > 4096:
        parser.error("--resolution must be between 64 and 4096")
    return args


def main() -> int:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    args = _parse_args(argv)
    report = generate(args.output, args.report, args.resolution, args.export_collection)
    return 0 if report["status"] in {"ok", "not_needed", "partial"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
