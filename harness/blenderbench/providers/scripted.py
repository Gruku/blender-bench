from .base import ModelTurn, ToolCall


def build_cube_completion() -> list[ModelTurn]:
    """A one-shot completion: one message with a fenced Python cube script
    (cube + sun + camera so the hero render isn't black)."""
    script = (
        "import bpy\n"
        "bpy.ops.mesh.primitive_cube_add(size=2.0, location=(0, 0, 0))\n"
        "light = bpy.data.lights.new('L', type='SUN')\n"
        "light.energy = 3.0\n"
        "lo = bpy.data.objects.new('L', light)\n"
        "bpy.context.scene.collection.objects.link(lo)\n"
        "cam = bpy.data.cameras.new('Cam')\n"
        "co = bpy.data.objects.new('Cam', cam)\n"
        "bpy.context.scene.collection.objects.link(co)\n"
        "co.location = (0, -6, 3)\n"
        "co.rotation_euler = (1.1, 0, 0)\n"
        "bpy.context.scene.camera = co\n"
    )
    return [ModelTurn(text=f"```python\n{script}```", tool_calls=[])]


def build_cube_script(*, lit: bool = False) -> list[ModelTurn]:
    code = "import bpy\nbpy.ops.mesh.primitive_cube_add(size=2.0, location=(0, 0, 0))"
    if lit:
        # Keep the one-object fixture for tests that audit the object count.
        code += (
            "\nbpy.ops.object.light_add(type='SUN', rotation=(0.6, -0.5, 0.3))"
            "\nbpy.context.object.data.energy = 3.0"
        )
    return [
        ModelTurn(text=None, tool_calls=[ToolCall("1", "execute_blender_code", {"code": code})]),
        ModelTurn(text="DONE", tool_calls=[]),
    ]
