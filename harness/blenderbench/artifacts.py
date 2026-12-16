import base64
import binascii
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

METRIC_KEYS = (
    "run_id", "task", "suite", "prompt_version", "prompt_blocks",
    "system_prompt_id", "system_prompt_version", "harness_prompt_version",
    "category_system_prompt_id", "category_system_prompt_version",
    "slug", "model", "harness", "mode", "rep", "reasoning", "status",
    "done_declared", "tool_calls", "turns", "tokens_in", "tokens_out",
    "cost_usd", "duration_s", "errors", "vision_used", "images_delivered",
    "asset_providers", "capture", "cached_tokens", "caching_enabled",
    # Environment provenance (web-launch-020). All optional / nullable so old
    # metrics.json files parse unchanged: build_metrics defaults every key to
    # None and readers treat their absence as null.
    "blender_version", "started_at", "finished_at",
    "mcp_addon_version", "mcp_server_version",
    # Which API served the model calls ("openrouter" | "anthropic" |
    # "openai" | "google"; null on older runs). Contestant identity (slug) is
    # route-independent, so this is the only record of it. On the direct
    # routes ("anthropic", "openai", "google"), cost_usd is computed from the harness
    # price table rather than billed by the provider.
    "provider_route",
    # Which backend of a multi-backend route served it: "gemini-api" |
    # "vertex" on the "google" route; null for every other route.
    "provider_backend",
    # Which of the runner's named keys for that route billed the run:
    # {"id", "name"} (never the key); null when the key came from the
    # environment rather than a runner key slot, and on older runs.
    "provider_key",
    # Supplied task inputs with sha256 hashes: {"references": [{path, sha256}],
    # "start_blend": {path, sha256} | null}; null when the task supplies none.
    "inputs",
    # Why the run never started, when status is "setup_failed": {"stage",
    # "headline", "stderr_tail"} for an MCP server that failed to start; null otherwise.
    "setup_failure",
    # Seconds the model/tool loop ran (what the task's wall-clock budget bounds); null on runs
    # from before it was recorded. A resumed run's is the total across its sessions.
    "model_time_s",
    # Why the model loop ended: done | time | tool_calls | no_tool_calls | error (blenderbench.resume
    # derives it for runs recorded before this existed). A resumed run's is its last session's.
    "stop_reason",
    # The limits that applied: {"wall_clock_min", "tool_calls"} (the task's full budget, also on a resume).
    "budget",
    # One {"at", "previous_status", "previous_duration_s", "previous_cost_usd", "runner",
    # "provider_key"} per time a budget-exhausted run was resumed (blenderbench.resume); null if never.
    "resumed",
    # USD of model-call attempts that broke in transit after the vendor had accepted the request (a stream
    # that died mid-answer, retried): already INCLUDED in cost_usd, kept apart so the figure is auditable.
    # Priced from the usage the stream reported, else estimated from the previous prompt; null = none.
    "failed_attempts_cost_usd",
    # Animate variant runs only (task_variants): {"kind", "base_task", "source_run_id", "source_scene_sha256",
    # "source_finished_at", "template_version", "hint"}; null on every other run.
    "variant",
)


def make_run_id(task_id: str, slug: str, rep: int, now: datetime) -> str:
    slug_part = slug.replace("/", "-")
    return f"{task_id}__{slug_part}__r{rep}__{now.strftime('%Y%m%d-%H%M%S')}"


class RunDir:
    def __init__(self, root: Path, run_id: str):
        self.path = root / run_id
        (self.path / "renders").mkdir(parents=True, exist_ok=True)

    @property
    def transcript_path(self) -> Path:
        return self.path / "transcript.jsonl"

    @property
    def metrics_path(self) -> Path:
        return self.path / "metrics.json"

    @property
    def blend_path(self) -> Path:
        return self.path / "scene.blend"

    @property
    def screenshots_dir(self) -> Path:
        """Content-addressed sidecar dir for screenshots pulled out of the
        transcript. Created lazily by the writer only when an image appears."""
        return self.path / "screenshots"


# Screenshots pulled out of the transcript live under this dir (relative to the
# run dir) and are referenced by content hash. The prefix is a fixed contract:
# transcript refs are "screenshots/<name>.png" and in-string markers are
# "bb-image:screenshots/<name>.png". The web viewers resolve exactly these.
SCREENSHOTS_PREFIX = "screenshots/"

# A base64 image data URL as it appears inside a wire body or an image_url
# content part: data:image/<fmt>;base64,<blob>. The blob is standard base64
# (alphabet has no '"' or whitespace), so it ends cleanly at the JSON string
# quote. json.dumps never escapes '/', so the '/' in the alphabet survives.
_DATA_URL_RE = re.compile(r"data:image/[A-Za-z0-9.+-]+;base64,([A-Za-z0-9+/]+=*)")
# The Anthropic Messages API carries the same screenshot as a base64 image
# *source* object instead of a data URL; inside a recorded wire body it reads
# "media_type":"image/png","data":"<blob>" (the provider emits that key order).
# Gemini's inline_data blob is the same shape keyed "mime_type" (or
# "mimeType"), also in that order on the wire. Only the blob is swapped for a
# marker, so the body stays valid JSON.
_B64_SOURCE_RE = re.compile(
    r'("(?:media_type|mime_type|mimeType)":\s*"image/[A-Za-z0-9.+-]+",\s*"data":\s*")'
    r'([A-Za-z0-9+/]+=*)(")')


class MediaSidecarWriter:
    """Pull screenshots out of a transcript payload into content-addressed
    sidecar files, so a screenshot is stored once and referenced everywhere
    instead of re-embedded as base64 on every turn.

    User intent: a single sonnet-5 run produced an 840 MB transcript because
    every screenshot was re-serialized quadratically (inline in tool_result,
    again in each later turn's message history, and twice more in each wire
    body). Storing each unique image once and referencing it keeps published
    transcripts small enough to serve to browsers.

    Shared by the live ``TranscriptWriter`` and the ``strip-transcript`` retro
    tool, so both apply exactly one extraction contract. Every transform is
    idempotent: already-extracted payloads pass through unchanged.
    """

    def __init__(self, media_dir: Path, prefix: str = SCREENSHOTS_PREFIX):
        self._dir = media_dir
        self._prefix = prefix
        self._seen: set[str] = set()

    def _store(self, png_bytes: bytes) -> str:
        """Write ``png_bytes`` under its content hash (once) and return its ref."""
        name = hashlib.sha256(png_bytes).hexdigest()[:16]
        if name not in self._seen:
            self._dir.mkdir(parents=True, exist_ok=True)
            target = self._dir / f"{name}.png"
            if not target.exists():
                target.write_bytes(png_bytes)
            self._seen.add(name)
        return f"{self._prefix}{name}.png"

    def _store_b64(self, blob: str) -> str | None:
        """Decode base64 ``blob`` and store it; None if it will not decode."""
        try:
            data = base64.b64decode(blob)
        except (binascii.Error, ValueError):
            return None
        return self._store(data)

    def _substitute_data_urls(self, text: str) -> str:
        def repl(match: re.Match) -> str:
            ref = self._store_b64(match.group(1))
            return f"bb-image:{ref}" if ref is not None else match.group(0)

        def repl_source(match: re.Match) -> str:
            ref = self._store_b64(match.group(2))
            if ref is None:
                return match.group(0)
            return f"{match.group(1)}bb-image:{ref}{match.group(3)}"

        return _B64_SOURCE_RE.sub(repl_source, _DATA_URL_RE.sub(repl, text))

    def transform(self, node):
        """Return a copy of ``node`` with images extracted to sidecars.

        Rules (contract): ``image_b64: <blob>`` becomes ``image_ref:
        screenshots/<name>.png``; a null ``image_b64`` is dropped (``has_image``
        already conveys absence). ``body_base64`` becomes ``body_sha256`` (hex
        of the ORIGINAL body bytes, computed before any substitution) — wire
        byte-fidelity is deliberately traded for size. Every string is scanned
        for data URLs, which become ``bb-image:`` markers.
        """
        if isinstance(node, dict):
            out: dict = {}
            for key, value in node.items():
                if key == "image_b64":
                    if isinstance(value, str):
                        ref = self._store_b64(value)
                        if ref is None:
                            out[key] = value  # undecodable — keep it inline
                        else:
                            out["image_ref"] = ref
                    # value is None -> drop; has_image marks the absence
                    continue
                if key == "body_base64" and isinstance(value, str):
                    out["body_sha256"] = self._body_sha256(value)
                    continue
                out[key] = self.transform(value)
            return out
        if isinstance(node, list):
            return [self.transform(item) for item in node]
        if isinstance(node, str):
            return self._substitute_data_urls(node)
        return node

    @staticmethod
    def _body_sha256(blob: str) -> str:
        """Hash the ORIGINAL wire body bytes that ``body_base64`` byte-faithfully
        encodes. Reconstruction is re-inlining the sidecars into the body text."""
        try:
            return hashlib.sha256(base64.b64decode(blob)).hexdigest()
        except (binascii.Error, ValueError):
            return hashlib.sha256(blob.encode("utf-8")).hexdigest()


class TranscriptWriter:
    def __init__(self, path: Path, media_dir: Path | None = None):
        # media_dir is optional so callers that never carry screenshots (and
        # apps/console, which imports blenderbench directly) keep the old inline
        # behavior. When set, images are pulled out into content-addressed
        # sidecars under it and referenced from the transcript.
        self._fh = path.open("a", encoding="utf-8")
        self._media = MediaSidecarWriter(media_dir) if media_dir is not None else None

    def event(self, type: str, **payload) -> None:
        record = {"ts": datetime.now(timezone.utc).isoformat(), "type": type, **payload}
        if self._media is not None:
            record = self._media.transform(record)
        self._fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        self._fh.flush()

    def close(self) -> None:
        self._fh.close()


def strip_transcript(run_dir: Path) -> tuple[int, int]:
    """Rewrite ``run_dir/transcript.jsonl`` in place, extracting inline images
    to content-addressed sidecars under ``run_dir/screenshots/``.

    Streams line by line (transcripts reach ~1 GB; individual lines may be tens
    of MB, which is fine to hold one at a time), writes a temp file in the same
    directory, then atomically replaces the original. Idempotent: an already
    stripped transcript is rewritten to identical content. Returns
    ``(bytes_before, bytes_after)``.
    """
    transcript = run_dir / "transcript.jsonl"
    if not transcript.is_file():
        raise FileNotFoundError(transcript)
    before = transcript.stat().st_size
    extractor = MediaSidecarWriter(run_dir / "screenshots")
    tmp = transcript.with_suffix(".jsonl.tmp")
    try:
        with transcript.open("r", encoding="utf-8", newline="") as src, \
                tmp.open("w", encoding="utf-8", newline="") as dst:
            for line in src:
                # Preserve the exact terminator (Windows transcripts are CRLF) so a
                # no-op strip is byte-identical rather than churning line endings.
                body = line.rstrip("\r\n")
                terminator = line[len(body):]
                if not body:
                    dst.write(line)
                    continue
                try:
                    record = json.loads(body)
                except json.JSONDecodeError:
                    dst.write(line)  # not our line to rewrite — pass it through
                    continue
                record = extractor.transform(record)
                dst.write(json.dumps(record, ensure_ascii=False) + (terminator or "\n"))
        os.replace(tmp, transcript)
    finally:
        tmp.unlink(missing_ok=True)
    return before, transcript.stat().st_size


def build_metrics(**overrides) -> dict:
    metrics: dict = {k: None for k in METRIC_KEYS}
    metrics["errors"] = []
    metrics["capture"] = {}
    for key, value in overrides.items():
        if key not in METRIC_KEYS:
            raise KeyError(f"unknown metrics key: {key}")
        metrics[key] = value
    return metrics


def write_metrics(path: Path, metrics: dict) -> None:
    path.write_text(json.dumps(metrics, indent=2, ensure_ascii=False), encoding="utf-8")
