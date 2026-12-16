"""Identify authored sky spheres without treating a room or a planet as a background."""
import re


def is_sky_sphere(obj, eye):
    if obj.type != "MESH" or obj.hide_render or not obj.visible_camera:
        return False
    labels = [obj.name, *(m.name for m in obj.data.materials if m)]
    if not any(re.search(r"\b(?:sky(?:dome|box|sphere)?|clouds?|cloudbanks?|cumulus)\b",
                         label.lower().replace("_", " ")) for label in labels):
        return False
    # Check the mesh itself. A square cloud card, room or irregular cloud bank can
    # have a similar bounding box, but its vertices won't trace a distant sphere.
    from mathutils import Vector
    corners = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    center = sum(corners, Vector()) / 8
    radius = max(obj.dimensions) / 2
    vertices = obj.data.vertices
    if radius <= 0 or min(obj.dimensions) < 1.9 * radius or len(vertices) < 32:
        return False
    if (eye - center).length > radius * 0.8:
        return False
    return all(abs((obj.matrix_world @ v.co - center).length - radius) < radius * 0.05
               for v in vertices)


def sky_shells(scene):
    if not scene.camera:
        return []
    eye = scene.camera.matrix_world.translation
    return [o for o in scene.objects if is_sky_sphere(o, eye)]
