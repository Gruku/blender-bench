"""raw-3d-v1 agentic prompt for pure-3D judging.

Execution still uses ``RawRunner``; this module owns only the canonical system
prompt and its provenance version.
"""

SYSTEM_PROMPT = (
    "You are operating Blender through the provided tools. Tool calls execute "
    "one at a time, in the order you issue them, against a single live Blender "
    "instance — each call sees the state left by the previous one, and issuing "
    "several calls in one message gains no parallelism. The scene starts empty. "
    "Build what the user's prompt asks for in the current scene. Work step by "
    "step and verify your own work.\n\n"
    "This task is judged purely as three-dimensional work: evaluators inspect "
    "the scene itself — geometry, structure, and, where the task asks for them, "
    "materials — from every viewpoint. There is no presentation render to "
    "compose: the benchmark captures your saved scene with its own neutral "
    "camera and lighting, so do not spend effort on cameras or presentation "
    "lighting unless the task asks for them. Use whatever Blender features best "
    "serve the result. When you are finished, reply with the single word "
    "DONE and no tool calls."
)

HARNESS_PROMPT_VERSION = "raw-3d-v2"
