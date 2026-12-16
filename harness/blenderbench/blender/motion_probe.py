"""Runs INSIDE Blender (bundled ahead of capture_bpy.py, see capture_source.py) and, for classify_motion, in the harness
tests. Pure Python: it reads bpy objects by attribute only, so it needs no bpy import and the comparison is testable alone.

User intent: an animate variant whose model never animated anything (or only moved the camera) must not enter the vote
pool as if it were a film. While the video frames render, a handful of snapshots of everything that can move (object
and bone transforms, shape keys, lights, camera lens, modifier and material inputs) are compared; the verdict goes into
renders/capture_result.json as no_motion / camera_only, like the blank-hero flag.

no_motion is True only when two independent signals agree: the data probe (transforms, bones, shape keys, lights, inputs)
and the evaluated geometry (mesh vertex signatures, instances and particles from the depsgraph, which is what sees cloth,
soft body, fluid, particles, geometry-nodes time and simulation zones, Wave / Ocean and other time-driven modifiers).
Anything the probe cannot see (a cap hit, an object type it cannot read, no depsgraph) makes the verdict None: unknown
never excludes a run from voting.
"""
from array import array

MOTION_EPS = 1e-4  # smaller than any visible change in metres, radians or unit-less input values
MOTION_SAMPLES = 12  # snapshots per video: first frame, last frame and evenly spaced frames between
MOTION_MAX_VALUES = 200000  # cap on one snapshot's data values, so a huge scene costs a bounded amount of time
MOTION_MAX_VERTS = 500000  # cap on evaluated vertices read per snapshot
MOTION_MAX_INSTANCES = 50000  # cap on depsgraph instances read per snapshot
MOTION_PARTICLES = 64  # particles sampled per particle system
GEOMETRY_TYPES = ("MESH", "CURVE", "SURFACE", "FONT", "META")  # types Object.to_mesh can read
UNMEASURED_TYPES = ("CURVES", "POINTCLOUD", "VOLUME", "GREASEPENCIL")  # geometry nodes can make these; to_mesh cannot read them
FAILED_KEY = "_failed"  # marks motion_failed_snapshot()
META_KEY = "_meta"  # (truncated, geometry measured) of one snapshot; never a motion key
MOTION_LIST_LIMIT = 20  # keys named in the verdict


def motion_sample_frames(frames, count=MOTION_SAMPLES):
    """Frames (1-based) to snapshot out of 1..frames: always the first and the last."""
    frames = int(frames)
    if frames <= 1:
        return [1] if frames == 1 else []
    count = max(2, min(int(count), frames))
    picked = {1 + round(i * (frames - 1) / (count - 1)) for i in range(count)}
    return sorted(picked)


def _numbers(value):
    """A number or a flat sequence of numbers as a tuple of floats; None for anything else."""
    if isinstance(value, bool):
        return (float(value),)
    if isinstance(value, (int, float)):
        return (float(value),)
    try:
        out = tuple(float(x) for x in value)
    except (TypeError, ValueError):
        return None
    return out if len(out) <= 64 else None


def _matrix(matrix):
    return tuple(float(v) for row in matrix for v in row)


def _camera_rig(scene):
    """Names of the EMPTY parents of every camera: moving one moves only the camera (a dolly or crane rig), so its motion
    is camera motion. A mesh parent is real geometry and stays subject motion."""
    rig = set()
    for obj in scene.objects:
        if obj.type != "CAMERA":
            continue
        parent, hops = getattr(obj, "parent", None), 0
        while parent is not None and hops < 32:
            if parent.type == "EMPTY":
                rig.add(parent.name)
            parent, hops = getattr(parent, "parent", None), hops + 1
    return rig


def _evaluated_geometry(scene, depsgraph, put, state):
    """Signatures of what the depsgraph really evaluates: the part of the scene the data probe is blind to."""
    verts_left = MOTION_MAX_VERTS
    for obj in scene.objects:
        kind = obj.type
        if obj.hide_render or kind == "CAMERA":
            continue
        if kind in UNMEASURED_TYPES:
            state["unmeasured"] = True
            continue
        if kind not in GEOMETRY_TYPES:
            continue
        try:
            evaluated = obj.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
        except Exception:
            state["unmeasured"] = True
            continue
        try:
            count = len(mesh.vertices)
            if count > verts_left:
                state["truncated"] = True
                continue
            verts_left -= count
            buf = array("f", [0.0]) * (3 * count)
            if count:
                mesh.vertices.foreach_get("co", buf)
            put("geo:" + obj.name, (float(count), sum(buf[0::3]), sum(buf[1::3]), sum(buf[2::3]), sum(map(abs, buf))))
            for index, system in enumerate(getattr(evaluated, "particle_systems", ())):
                seen, total = 0, [0.0, 0.0, 0.0]
                for particle in system.particles:
                    if seen >= MOTION_PARTICLES:
                        break
                    total = [t + float(c) for t, c in zip(total, particle.location)]
                    seen += 1
                put("ps:" + obj.name + ":" + str(index), (float(seen), *total))
        except Exception:
            state["unmeasured"] = True
        finally:
            try:
                evaluated.to_mesh_clear()
            except Exception:
                pass
    count, total = 0, [0.0] * 16
    for inst in depsgraph.object_instances:
        if not inst.is_instance:
            continue
        count += 1
        if count > MOTION_MAX_INSTANCES:
            state["truncated"] = True
            break
        total = [t + float(v) for t, v in zip(total, _matrix(inst.matrix_world))]
    put("inst", (float(min(count, MOTION_MAX_INSTANCES)), *total))


MOTION_GROUP_DEPTH = 8  # node groups followed inside node groups


def _node_values(owner, tree, put, seen, depth):
    """Default values of every node input AND output socket (Value / RGB nodes keep theirs on an output), following node
    groups (their own interior animates independently of the group node's inputs) once each, to a bounded depth."""
    if id(tree) in seen or depth > MOTION_GROUP_DEPTH:
        return
    seen.add(id(tree))
    for node in tree.nodes:
        for index, socket in enumerate(node.inputs):
            put("node:" + owner + ":" + node.name + ":" + str(index), _numbers(getattr(socket, "default_value", None)))
        for index, socket in enumerate(getattr(node, "outputs", ())):
            put("node:" + owner + ":" + node.name + ":out" + str(index), _numbers(getattr(socket, "default_value", None)))
        inner = getattr(node, "node_tree", None)
        if inner is not None:
            _node_values(owner + ":" + node.name, inner, put, seen, depth + 1)


def motion_failed_snapshot():
    """Stands in for a snapshot that could not be taken: it proves nothing, so classify_motion cannot call the film static."""
    return {FAILED_KEY: (1.0,), META_KEY: (0.0, 0.0)}


def motion_snapshot(scene, materials=(), depsgraph=None):
    """{key: tuple of floats} for everything in `scene` that can move. Keys starting with "cam:" belong to cameras (and
    their empty rigs). With a `depsgraph` the evaluated geometry is signed too (keys geo: / ps: / inst); META_KEY records
    whether the snapshot is complete, which classify_motion needs before it dares to say nothing moved."""
    snap = {}
    budget = [MOTION_MAX_VALUES]
    state = {"truncated": False, "unmeasured": depsgraph is None}
    rig = _camera_rig(scene)

    def put(key, values):
        if values is None:
            return
        if budget[0] <= 0:
            state["truncated"] = True
            return
        snap[key] = values
        budget[0] -= len(values)

    for obj in scene.objects:
        name = obj.name
        try:
            kind = obj.type
            if kind == "CAMERA":
                data = obj.data
                put("cam:" + name, _matrix(obj.matrix_world))
                put("cam:lens:" + name, (float(data.lens), float(data.shift_x), float(data.shift_y),
                                         float(data.dof.focus_distance), float(data.dof.aperture_fstop)))
                continue
            put(("cam:rig:" if name in rig else "obj:") + name, _matrix(obj.matrix_world) + (float(obj.hide_render),))
            if kind == "LIGHT":
                data = obj.data
                put("light:" + name, (float(data.energy), *tuple(float(c) for c in data.color)))
            if kind == "ARMATURE" and obj.pose is not None:
                for bone in obj.pose.bones:
                    put("bone:" + name + ":" + bone.name, _matrix(bone.matrix))
            shape_keys = getattr(getattr(obj, "data", None), "shape_keys", None)
            if shape_keys is not None:
                for block in shape_keys.key_blocks:
                    put("sk:" + name + ":" + block.name, (float(block.value),))
            for mod in getattr(obj, "modifiers", ()):
                for prop in list(mod.keys()):  # geometry-nodes inputs are custom properties on the modifier
                    put("mod:" + name + ":" + mod.name + ":" + prop, _numbers(mod[prop]))
        except Exception:
            state["unmeasured"] = True  # an object the probe could not read is an object it cannot vouch for
            continue
    node_trees = [(m.name, m.node_tree) for m in materials if getattr(m, "node_tree", None) is not None]
    world = getattr(scene, "world", None)
    if world is not None and getattr(world, "node_tree", None) is not None:
        node_trees.append(("world:" + world.name, world.node_tree))
    for owner, tree in node_trees:
        try:
            _node_values(owner, tree, put, set(), 0)
        except Exception:
            state["unmeasured"] = True
            continue
    if depsgraph is not None:
        try:
            _evaluated_geometry(scene, depsgraph, put, state)
        except Exception:
            state["unmeasured"] = True
    snap[META_KEY] = (float(state["truncated"]), float(not state["unmeasured"] and not state["truncated"]))
    return snap


def _differs(a, b, eps):
    if a is None or b is None or len(a) != len(b):
        return a != b
    return any(abs(x - y) > eps for x, y in zip(a, b))


def classify_motion(samples, eps=MOTION_EPS):
    """The motion verdict from snapshots taken across the frame range.

    moving: the (first few) keys that changed. no_motion: nothing but a camera (or its empty rig) changes AND every snapshot
    was complete (nothing truncated or unreadable, evaluated geometry measured); camera_only: no_motion while a camera
    does move. Anything unprovable is None, never True: with fewer than two snapshots, with a capped or partly unreadable
    snapshot, or without the depsgraph, "nothing moved" cannot be claimed. Seeing a subject move is proof either way."""
    if len(samples) < 2:
        return {"no_motion": None, "camera_only": None, "moving": [], "samples": len(samples), "unknown": "too few snapshots"}
    failed = any(FAILED_KEY in s for s in samples)
    samples = [s for s in samples if FAILED_KEY not in s]
    if len(samples) < 2:
        return {"no_motion": None, "camera_only": None, "moving": [], "samples": len(samples), "unknown": "too few snapshots"}
    first = samples[0]
    moved = set()
    for later in samples[1:]:
        for key in set(first) | set(later):
            if key != META_KEY and key not in moved and _differs(first.get(key), later.get(key), eps):
                moved.add(key)
    subject = sorted(k for k in moved if not k.startswith("cam:"))
    camera = sorted(k for k in moved if k.startswith("cam:"))
    metas = [s.get(META_KEY) for s in samples]
    truncated = any(m is None or m[0] for m in metas)
    complete = not failed and all(m is not None and m[1] for m in metas)
    out = {"moving": (subject + camera)[:MOTION_LIST_LIMIT], "samples": len(samples)}
    if subject:
        return {**out, "no_motion": False, "camera_only": False}
    if not complete:
        why = "snapshot capped (too many objects, vertices or instances)" if truncated and any(m and m[0] for m in metas) else "geometry not fully measured"
        return {**out, "no_motion": None, "camera_only": None, "unknown": why}
    return {**out, "no_motion": True, "camera_only": bool(camera)}
