"""User intent: a glb-deliverable task is judged from exactly what the model put in its
`export` collection, so every GLB the benchmark writes for it (scene.glb and the baked
scene.preview.glb) holds only that collection; with no usable collection it falls back to
the whole scene, as before, and says so in the record.

Pure bpy, no harness imports: capture (agentic MCP, one-shot, rerender) bundles this file
as text ahead of capture_bpy.py, and material_preview_bpy.py imports it as a sibling.
"""
import bpy

# Objects that never belong to an exported game asset, even inside `export`.
GLB_EXPORT_SKIP_TYPES = ("CAMERA", "LIGHT", "LIGHT_PROBE", "SPEAKER")


def glb_find_export_collection(name):
    """The scene collection whose name equals `name` case-insensitively; an exact match
    wins over other casings. None when the scene has no such collection."""
    if not name:
        return None
    wanted = name.lower()
    try:
        found = [c for c in bpy.context.scene.collection.children_recursive
                 if c.name.lower() == wanted]
    except Exception:
        return None
    for coll in found:
        if coll.name == name:
            return coll
    return sorted(found, key=lambda c: c.name)[0] if found else None


def glb_export_objects(coll):
    """Objects an export of `coll` depends on: the collection and its children, plus the
    sources their collection instances reference (the instances are built from them)."""
    seen = set()
    out = []
    pending = [coll]
    visited = set()
    while pending:
        current = pending.pop()
        if current.name_full in visited:
            continue
        visited.add(current.name_full)
        for obj in current.all_objects:
            if obj.name_full in seen:
                continue
            seen.add(obj.name_full)
            out.append(obj)
            inst = getattr(obj, "instance_collection", None)
            if getattr(obj, "instance_type", "") == "COLLECTION" and inst is not None:
                pending.append(inst)
    return out


def _glb_mesh_triangles(mesh):
    try:
        totals = [0] * len(mesh.polygons)
        mesh.polygons.foreach_get("loop_total", totals)
        return sum(n - 2 for n in totals if n >= 3)
    except Exception:
        return 0


def glb_count_triangles(objects=None):
    """Evaluated triangles of `objects` (all scene geometry when None), instances included."""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    names = None if objects is None else {o.name_full for o in objects}
    total = 0
    for inst in depsgraph.object_instances:
        owner = inst.parent if inst.is_instance and inst.parent is not None else inst.object
        if names is not None and owner.original.name_full not in names:
            continue
        obj = inst.object
        if obj.type == "MESH":
            total += _glb_mesh_triangles(obj.data)
        elif obj.type in ("CURVE", "SURFACE", "FONT", "META"):
            try:
                mesh = obj.to_mesh()
                total += _glb_mesh_triangles(mesh)
            except Exception:
                pass
            finally:
                try:
                    obj.to_mesh_clear()
                except Exception:
                    pass
    return total


def _glb_layer_collections(layer, colls):
    """The view-layer entries of `colls` (an export collection and its children)."""
    found = []
    if layer.collection.name_full in colls:
        found.append(layer)
    for child in layer.children:
        found += _glb_layer_collections(child, colls)
    return found


def _glb_select_only(coll, objects):
    """Select exactly `objects` for a use_selection export, first lifting whatever keeps
    them unselectable (hidden or unselectable objects, excluded or hidden collections).
    Returns (selected objects, restore callback); the scene is put back as it was."""
    view_layer = bpy.context.view_layer
    undo = []
    subtree = {coll.name_full} | {c.name_full for c in coll.children_recursive}
    for c in [coll] + list(coll.children_recursive):
        undo.append((c, "hide_viewport", c.hide_viewport))
        undo.append((c, "hide_select", c.hide_select))
        c.hide_viewport = False
        c.hide_select = False
    # Layer collections are rebuilt when `exclude` changes, so they are restored by
    # collection name, never through a held reference.
    layer_undo = []
    for layer in _glb_layer_collections(view_layer.layer_collection, subtree):
        layer_undo.append((layer.collection.name_full, layer.exclude, layer.hide_viewport))
    for name, _exclude, _hidden in layer_undo:
        for layer in _glb_layer_collections(view_layer.layer_collection, {name}):
            layer.exclude = False
            layer.hide_viewport = False
    view_layer.update()
    selected_before = [o for o in view_layer.objects if o.select_get()]
    active_before = view_layer.objects.active
    hidden_before = []
    for o in view_layer.objects:
        o.select_set(False)
    selected = []
    for o in objects:
        if o.name not in view_layer.objects:
            continue
        undo.append((o, "hide_viewport", o.hide_viewport))
        undo.append((o, "hide_select", o.hide_select))
        o.hide_viewport = False
        o.hide_select = False
        if o.hide_get():
            hidden_before.append(o)
            o.hide_set(False)
        o.select_set(True)
        if o.select_get():
            selected.append(o)

    def restore():
        for o in view_layer.objects:
            o.select_set(False)
        for o in hidden_before:
            o.hide_set(True)
        for target, attr, value in reversed(undo):
            try:
                setattr(target, attr, value)
            except Exception:
                pass
        for name, exclude, hidden in layer_undo:
            for layer in _glb_layer_collections(view_layer.layer_collection, {name}):
                try:
                    layer.hide_viewport = hidden
                    layer.exclude = exclude
                except Exception:
                    pass
        view_layer.update()
        for o in selected_before:
            try:
                o.select_set(True)
            except Exception:
                pass
        view_layer.objects.active = active_before

    return selected, restore


def glb_export(filepath, export_collection=None):
    """Write the GLB. With `export_collection` (glb-deliverable tasks) export exactly that
    collection when it holds geometry, else the whole scene, and return the record
    {collection, objects, triangles, fallback, reason}. Without it export the whole scene
    exactly as before and return None."""
    record = None
    restore = None
    if export_collection:
        coll = glb_find_export_collection(export_collection)
        reason = "missing"
        if coll is not None:
            # Exported by selection, not the exporter's `collection` filter: that filter
            # also drops the geometry of collection instances whose source collection
            # sits outside `export` (instanced props), selection keeps it.
            wanted = [o for o in coll.all_objects if o.type not in GLB_EXPORT_SKIP_TYPES]
            objects, restore = _glb_select_only(coll, wanted)
            try:
                # Counted like the exporter writes them, with everything in the
                # collection made visible above: instanced geometry is attributed to
                # its instancer (glb_count_triangles).
                triangles = glb_count_triangles(objects)
            except Exception:
                restore()
                raise
            reason = None if triangles > 0 else "empty"
            if reason is not None:
                restore()
                restore = None
        if reason is None:
            record = {"collection": coll.name, "objects": len(objects),
                      "triangles": triangles, "fallback": False}
        else:
            # Fallback counts describe the whole-scene GLB loosely: every scene object
            # (cameras and lights included, the whole-scene GLB carries them) and the
            # triangles of what the viewport evaluates (hidden objects are skipped).
            record = {"collection": None,
                      "objects": len(bpy.context.scene.objects),
                      "triangles": glb_count_triangles(None),
                      "fallback": True, "reason": reason}
    # Collection mode drops cameras and lights: the game asset is the collection's
    # mesh/armature/animation content. Whole-scene mode keeps them, as before:
    # export_cameras because the web 3D viewer opens from the model's own camera,
    # export_lights (KHR_lights_punctual) so it can relight with the model's rig.
    # export_apply: modifiers must reach the GLB like they reach the render (the
    # exporter skips armature modifiers, so skinning survives).
    whole_scene = restore is None
    kwargs = {} if whole_scene else {"use_selection": True}
    try:
        bpy.ops.export_scene.gltf(
            filepath=str(filepath),
            export_format="GLB",
            export_cameras=whole_scene,
            export_lights=whole_scene,
            export_apply=True,
            **kwargs,
        )
    finally:
        if restore is not None:
            restore()
    return record
