import ast
import re
from dataclasses import dataclass, field

from ..artifacts import TranscriptWriter
from ..providers.base import Provider, recorded_chat

SYSTEM_PROMPT = (
    "You are writing a single Python script for Blender 5.1 using the bpy API. "
    "The scene starts empty. Your script must build everything the user's "
    "prompt asks for.\n\n"
    "You are building a real three-dimensional scene, and evaluators judge the "
    "whole scene and your final render side by side — a benchmark-generated "
    "360° camera orbit rendered in Cycles from your saved scene appears next "
    "to your presentation render, so forms that only "
    "read correctly from one angle will show. Build genuine 3D first, then "
    "present it well: before you finish, set up a camera and lighting to frame "
    "a single, well-composed presentation image of your result — a good scene "
    "that happens to have a well-placed camera and lights. The final benchmark "
    "capture overrides the scene render settings and renders in Cycles at "
    "1536x1536, 64 samples, with denoising and GPU acceleration (CPU fallback). "
    "Preview and validate materials, lighting, color management, and "
    "composition in Cycles; do not rely on EEVEE-only effects. Use whatever "
    "Blender features best serve the result."
    "\n\n"
    "The harness saves scene.blend and renders after your script returns; do "
    "not call save_as_mainfile or render yourself, and do not assume /tmp or "
    "/mnt/data exists. With the AgX view transform use exact look names such "
    "as 'AgX - Punchy' or 'AgX - Medium High Contrast'. Check that optional "
    "properties and node inputs exist before assigning them; an unsupported "
    "presentation setting must not prevent the scene from being built.\n\n"
    "You get one "
    "attempt: the script runs once, headless, with no feedback and no chance to "
    "iterate, so write robust code. Reply with exactly one fenced Python code "
    "block containing the complete script and nothing else."
)
HARNESS_PROMPT_VERSION = "oneshot-v5"

# Blender 4.2-4.4 named the EEVEE engine enum "BLENDER_EEVEE_NEXT"; 4.5+/5.x
# renamed it back to "BLENDER_EEVEE". Models trained in that window emit the
# stale token, and in one-shot there is no feedback loop to recover — the whole
# rest of the script dies on a line the benchmark capture overrides anyway.
# Rewriting it is an environment-compat shim, not a scoring aid; rewrites are
# recorded in the transcript and on the generation result.
LEGACY_API_REWRITES = {"BLENDER_EEVEE_NEXT": "BLENDER_EEVEE"}
LEGACY_AGX_LOOKS = {
    "Punchy", "Greyscale", "Very High Contrast", "High Contrast",
    "Medium High Contrast", "Base Contrast", "Medium Low Contrast",
    "Low Contrast", "Very Low Contrast",
}


def _attribute_path(node: ast.AST) -> str:
    """Only simple attribute chains; never duplicate a call's side effects."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = _attribute_path(node.value)
        return f"{parent}.{node.attr}" if parent else ""
    return ""


def apply_compat_rewrites(script: str) -> tuple[str, list[str]]:
    """Repair narrowly recognized setup statements, preserving source lines.

    Original model text is retained in the transcript. Unknown code errors
    remain errors: this is not a catch-and-ignore executor or a repair loop.
    """
    try:
        tree = ast.parse(script)
    except SyntaxError:
        return script, []

    source = script.encode("utf-8")
    offsets = [0]
    for line in source.splitlines(keepends=True):
        offsets.append(offsets[-1] + len(line))
    edits: list[tuple[int, int, bytes, str]] = []

    def replace(node: ast.AST, text: str, label: str) -> None:
        start = offsets[node.lineno - 1] + node.col_offset
        end = offsets[node.end_lineno - 1] + node.end_col_offset
        # AST columns are UTF-8 byte offsets, not character offsets.
        replacement = text.encode("utf-8")
        replacement += b"\n" * (source[start:end].count(b"\n") - replacement.count(b"\n"))
        edits.append((start, end, replacement, label))

    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target = _attribute_path(node.targets[0])
            value = node.value
            if not isinstance(value, ast.Constant) or not isinstance(value.value, str):
                continue
            if target.endswith(".render.engine") and value.value in LEGACY_API_REWRITES:
                new = LEGACY_API_REWRITES[value.value]
                replace(value, repr(new), f"{value.value} -> {new}")
            elif target.endswith(".view_settings.look") and value.value in LEGACY_AGX_LOOKS:
                settings = target.rsplit(".", 1)[0]
                new = "AgX - " + value.value
                replace(value, f"({new!r} if {settings}.view_transform == 'AgX' else {value.value!r})",
                        f"AgX look alias: {value.value} -> {new} (AgX only)")
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            call = node.value
            if _attribute_path(call.func) != "bpy.ops.wm.save_as_mainfile" or call.args:
                continue
            # Preserve checkpoints, computed paths, and calls used for a return
            # value. Only a plain save into a known foreign sandbox is deferred.
            if len(call.keywords) != 1 or call.keywords[0].arg != "filepath":
                continue
            path = call.keywords[0].value
            if (isinstance(path, ast.Constant) and isinstance(path.value, str)
                    and path.value.startswith(("/tmp/", "/mnt/data/"))):
                replace(node, "pass", "Foreign sandbox save deferred to harness scene.blend")

    applied: list[str] = []
    for _, _, _, label in sorted(edits):
        if label not in applied:
            applied.append(label)
    for start, end, replacement, _ in sorted(edits, reverse=True):
        source = source[:start] + replacement + source[end:]
    return source.decode("utf-8"), applied


# Match every complete fenced span; capture its info string and body. The
# info group excludes backticks/newlines so a block's closing fence can never
# be mistaken for the next block's opening fence.
_FENCE_RE = re.compile(r"```([^\n`]*)\r?\n(.*?)```", re.DOTALL)


def extract_last_code_block(text: str | None) -> str | None:
    if not text:
        return None
    candidates = [body for info, body in _FENCE_RE.findall(text)
                  if info.strip().lower() in ("", "python", "py")]
    if not candidates:
        return None
    return candidates[-1].strip() or None


@dataclass
class OneshotGeneration:
    script: str | None
    tokens_in: int | None = None
    tokens_out: int | None = None
    cost_usd: float | None = None
    failed_attempts_cost_usd: float | None = None
    errors: list[str] = field(default_factory=list)
    compat_rewrites: list[str] = field(default_factory=list)
    # The model declined (finish_reason "refusal"): run status "refused".
    refused: bool = False


class OneshotRunner:
    def __init__(self, provider: Provider, system_prompt: str = SYSTEM_PROMPT):
        self._provider = provider
        self._system_prompt = system_prompt

    async def generate(self, prompt: str,
                       transcript: TranscriptWriter) -> OneshotGeneration:
        messages = [
            {"role": "system", "content": self._system_prompt},
            {"role": "user", "content": prompt},
        ]
        transcript.event("system_prompt", text=self._system_prompt)
        transcript.event("user", text=prompt)

        turn = await recorded_chat(self._provider, messages, [], transcript, 1)
        transcript.event("assistant", text=turn.text)

        refused = turn.finish_reason == "refusal"
        # Code from a declined completion is never executed, even if a fenced
        # block made it out before the decline.
        script = None if refused else extract_last_code_block(turn.text)
        errors: list[str] = []
        rewrites: list[str] = []
        if refused:
            errors.append("model declined the request (finish_reason=refusal)")
        elif script is None:
            # A completion that hit the max-tokens cap has no closing fence to
            # find; say so rather than implying the model produced no code. The
            # truncated body is not runnable, so it is not salvaged.
            if turn.finish_reason == "length":
                errors.append(
                    "completion truncated at max tokens before a complete code "
                    "block (finish_reason=length)")
            else:
                errors.append("no python code block in completion")
        else:
            script, rewrites = apply_compat_rewrites(script)
            if rewrites:
                transcript.event("compat_rewrite", rewrites=rewrites)
        return OneshotGeneration(
            script=script, tokens_in=turn.tokens_in, tokens_out=turn.tokens_out,
            cost_usd=turn.cost_usd, failed_attempts_cost_usd=turn.failed_attempts_cost_usd,
            errors=errors, compat_rewrites=rewrites,
            refused=refused)
