#!/usr/bin/env bash
# Stage web-viewable artifacts of status:ok runs for shipping to the VPS.
# Copies only what the site reads (metrics.json + transcript.jsonl + renders/ +
# screenshots/ + scene.glb + lighting.json) and skips the heavy scene.blend. runs/
# is gitignored, so this is how run data reaches the deployed container's read-only mount.
#
# Archived runs (runs/_archive/<id>/) ship too, into .stage/runs/_archive/, so the
# site's ARCHIVE section stays populated. They are HAND-CURATED, so the status:ok
# gate does NOT apply to them (an aborted run may be archived) — but they pass the
# exact same sanitize + credential-audit gates as active runs, since archived
# transcripts and renders are just as public.
#
# Transcripts are near-lossless — full prompts, tool calls, and provider
# request/response wire bodies; images are deduplicated into screenshots/ sidecars
# referenced by image_ref (web-launch-044) — and the endpoint that serves them is public and
# unauthenticated. They therefore pass a safety gate before staging completes; see
# "safety gate" below. Do not add a transcript copy path that bypasses it.
#
# Renders are not innocent either: Blender stamps the absolute output filepath into
# every PNG's tEXt metadata chunk, so the same local paths leak through the images.
# Renders have shipped since day one, which means that leak predates the transcript
# gate and is already public — re-staging with this gate in place remediates it, since
# deploy.sh replaces the remote runs/ wholesale. Same lesson each time: a local path
# escapes through whatever channel nobody scanned. The gate now covers both channels
# and proves absence by scanning raw bytes rather than assuming it.
#
# Usage: publish-runs.sh [runs-src-dir] [stage-dir]
#   runs-src-dir  default ../runs (repo runs/)
#   stage-dir     default ./.stage/runs
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${1:-$HERE/../runs}"
STAGE="${2:-$HERE/.stage/runs}"
EXCLUDE="$HERE/publish-exclude.txt"
ARCHIVE_DIRNAME="_archive"
# shellcheck source=lib/stage_splat.sh
source "$HERE/lib/stage_splat.sh"

# Web-optimized GLB companions are produced on the runner (in the run pipeline), never
# here. Just report runs that lack valid ones; their raw GLBs still ship.
# Stat-only check (never optimizes): which companions are still valid for their raw GLBs.
VALID_COMPANIONS="$(mktemp)"
if command -v uv >/dev/null 2>&1; then
  uv run --project "$HERE/../harness" python -m blenderbench.glb_optimize "$SRC"     > "$VALID_COMPANIONS" 2>/dev/null || : > "$VALID_COMPANIONS"
fi
# Scene-task runs ask for no GLB (outputs.outputs_for): they never get companions, so they are not "lacking".
NO_GLB_RUNS="$(mktemp)"
if command -v uv >/dev/null 2>&1; then
  uv run --project "$HERE/../harness" python -m blenderbench.glb_optimize "$SRC" --no-glb-tasks "$HERE/../tasks" > "$NO_GLB_RUNS" 2>/dev/null || : > "$NO_GLB_RUNS"
fi
lacking=0
for d in "$SRC"/*/ "$SRC/$ARCHIVE_DIRNAME"/*/; do
  [ -f "${d}scene.glb" ] || continue
  grep -Fxq "$(basename "$d")" "$NO_GLB_RUNS" && continue
  grep -Fxq "$(basename "$d")/scene.web.glb" "$VALID_COMPANIONS" || lacking=$((lacking + 1))
done
if [ "$lacking" -gt 0 ]; then
  echo "NOTE: $lacking runs lack web GLBs (raw GLBs ship; optimize them on a runner)" >&2
fi

rm -rf "$STAGE"
mkdir -p "$STAGE"

# Copy one run dir's web-viewable artifacts into "$2/<id>/". Same file set for
# active and archived runs; the caller decides which gate (status:ok) precedes it.
stage_run() {
  local d="$1" stage="$2"
  local id m
  id="$(basename "$d")"
  m="${d}metrics.json"
  mkdir -p "$stage/$id/renders"
  cp "$m" "$stage/$id/metrics.json"
  [ -f "${d}transcript.jsonl" ] && cp "${d}transcript.jsonl" "$stage/$id/transcript.jsonl"
  if [ -d "${d}renders" ]; then
    # Per-frame PNG dirs (anim/, sweep_<slug>/) are encode intermediates; the
    # .webm files ship instead, so skip those directories even if a run holds them. Every other file under renders/
    # ships, which includes the .mp4 twins (animation.mp4, orbit.mp4) made by the harness / `bench video-mp4`;
    # they pass the same sanitize + audit-renders gate below.
    for entry in "${d}renders/"* "${d}renders/".[!.]*; do
      [ -e "$entry" ] || continue
      case "$(basename "$entry")" in
        anim|sweep_*) [ -d "$entry" ] && continue ;;
      esac
      cp -r "$entry" "$stage/$id/renders/"
    done
  fi
  # Deduplicated transcript screenshots (new sidecar format, web-launch-044):
  # tool_result events reference these by image_ref instead of re-embedding
  # base64, and both viewers resolve them from here. They are Blender viewport
  # captures, so they carry the SAME local-path-in-PNG-tEXt leak as renders and
  # MUST pass the same sanitize+audit gate below. Optional: old runs have none.
  if [ -d "${d}screenshots" ]; then
    mkdir -p "$stage/$id/screenshots"
    cp -r "${d}screenshots/." "$stage/$id/screenshots/"
  fi
  [ -f "${d}scene.glb" ] && cp "${d}scene.glb" "$stage/$id/scene.glb"
  # Baked presentation GLB. The viewer offers BAKED purely on this file's presence,
  # so omitting it silently hides the toggle site-wide. Optional — runs whose
  # materials are already glTF-compatible ("not_needed") never produce one.
  [ -f "${d}scene.preview.glb" ] && cp "${d}scene.preview.glb" "$stage/$id/scene.preview.glb"
  # Web-optimized companions (bench optimize-glb): meshopt+WebP full scenes and a <1 MB
  # proxy for the progressive loader. Optional; the raw GLBs above stay as the fallback.
  # Only companions the manifest vouches for (no error, source/output sizes still match):
  # a stale one would show the wrong geometry. $VALID_COMPANIONS lists "<id>/<file>" lines.
  for f in scene.web.glb scene.preview.web.glb scene.proxy.glb; do
    if grep -Fxq "$id/$f" "$VALID_COMPANIONS" 2>/dev/null; then
      cp "${d}${f}" "$stage/$id/$f"
    fi
  done
  if grep -q "^$id/" "$VALID_COMPANIONS" 2>/dev/null && [ -f "${d}glb_optimize.json" ]; then
    cp "${d}glb_optimize.json" "$stage/$id/glb_optimize.json"
  fi
  # Lighting rig sidecar (glTF drops area/world/emissive lights); the SCENE-LIGHTS
  # viewer reads it. Optional — older runs won't have one.
  [ -f "${d}lighting.json" ] && cp "${d}lighting.json" "$stage/$id/lighting.json"
  # Gaussian-splat view (streamed SOG LOD, views, sky, status), from deploy/splat-publish-allowlist.txt.
  # NEVER model.ply or a training dataset: stage_splat copies only what that file names. The staged
  # sky PNG and views.json pass the same sanitize + audit gate below (the sky is a Blender render).
  stage_splat "${d%/}" "$stage/$id"
  return 0
}

# True when the run id is curated out via publish-exclude.txt (one id per line,
# # comments). Applies to active AND archived runs — an excluded run stays gone.
is_excluded() {
  [ -f "$EXCLUDE" ] && grep -Fxq "$1" <(grep -v '^#' "$EXCLUDE")
}

count=0
skipped=0
excluded=0
for d in "$SRC"/*/; do
  [ -d "$d" ] || continue
  id="$(basename "$d")"
  # The archive is staged separately, below; never treat it as a run here.
  [ "$id" = "$ARCHIVE_DIRNAME" ] && continue
  if is_excluded "$id"; then
    excluded=$((excluded + 1))
    continue
  fi
  m="${d}metrics.json"
  [ -f "$m" ] || { skipped=$((skipped + 1)); continue; }
  # Only publish successful runs.
  if ! grep -Eq '"status":[[:space:]]*"ok"' "$m"; then
    skipped=$((skipped + 1))
    continue
  fi
  stage_run "$d" "$STAGE"
  count=$((count + 1))
done

# --- archive staging ----------------------------------------------------------
# runs/_archive/<id>/ -> .stage/runs/_archive/<id>/, mirroring the on-disk layout
# so the wholesale remote replace propagates the archive with no extra steps. No
# status:ok gate (hand-curated; aborted runs may be archived), but the same
# sanitize+audit gates run over $ASTAGE below.
ASTAGE="$STAGE/$ARCHIVE_DIRNAME"
archived=0
archive_excluded=0
if [ -d "$SRC/$ARCHIVE_DIRNAME" ]; then
  mkdir -p "$ASTAGE"
  for d in "$SRC/$ARCHIVE_DIRNAME"/*/; do
    [ -d "$d" ] || continue
    id="$(basename "$d")"
    if is_excluded "$id"; then
      archive_excluded=$((archive_excluded + 1))
      continue
    fi
    [ -f "${d}metrics.json" ] || continue
    stage_run "$d" "$ASTAGE"
    archived=$((archived + 1))
  done
  # Nothing staged (all excluded / empty): drop the empty dir so the gate below,
  # which requires a non-empty directory, is skipped cleanly.
  [ "$archived" -gt 0 ] || rmdir "$ASTAGE" 2>/dev/null || true
fi

# --- safety gate --------------------------------------------------------------
# Runs against the STAGED copy, never the source, so it validates the exact bytes
# that ship. Order matters twice over: every sanitize step runs before every audit
# step, so each auditor re-scans the finished stage from scratch and trusts none of
# the transforms that produced it.
#
#   sanitize-transcripts -> redact personal data for ANY user, not just this PC's
#     (transcript_safety.redact_text: user-profile paths -> <home>, runner package
#     root -> <runner>, any checkout -> <repo>, Telegram/OneDrive folders -> <dir>,
#     private IPs -> <ip>, emails -> <email>, runner/dev hostnames -> <host>) and
#     strip direct-OpenAI encrypted reasoning (never gates)
#   sanitize-artifacts -> the same redaction, plus credential shapes -> <secret>, over
#     EVERY other staged text file (metrics.json, renders/capture_result.json,
#     lighting/camera/glb_optimize json, splat views/status/lod-meta). Runs made on a
#     runner carry the runner's paths in metrics.json error tracebacks too.
#   sanitize-renders -> drop tEXt/iTXt/zTXt chunks from every staged PNG. Lossless:
#     whole chunks are dropped, pixels are copied through byte-for-byte, never
#     re-encoded.
#   audit-transcripts --quarantine -> scan for credentials AND personal data left after
#     sanitizing (any user's profile path, private IP, email, known hostname; reason
#     "privacy-scan" in the marker). A transcript that hits is
#     deleted from the stage and replaced with a transcript.withheld marker; the run's
#     other artifacts still publish, and the site renders an honest "withheld" state
#     rather than a silent absence. Exits 0 so the deploy proceeds.
#   audit-artifacts -> scan every other staged text file for personal data and
#     credentials. Fatal, like audit-renders: metrics cannot be withheld, and a
#     leftover after sanitize-artifacts means the sanitizer is broken.
#   audit-renders -> scan every file under renders/ AND screenshots/ as raw bytes for
#     local paths and known secret values (the screenshots channel: transcript sidecars
#     are Blender captures with the same PNG-tEXt path leak, so sanitize-renders strips
#     them and this audits them). NO --quarantine counterpart, deliberately: a transcript
#     can be withheld because the run survives without it, but a render cannot — the site
#     needs the image. And a path that survived the stripper means the stripper is
#     broken and we do not understand the format we are shipping. So this one aborts
#     the publish instead of shipping around it.
#
# A gate that cannot run at all (missing uv, unreadable stage) exits non-zero and
# aborts the whole publish under `set -e` — fail closed. That is deliberate: if we
# cannot verify what we are about to publish, we publish nothing.
#
# The gate globs one directory deep (`*/transcript.jsonl`, `*/renders/**`), so it
# does NOT reach into the nested $ASTAGE subtree — archived runs are gated by a
# SECOND pass rooted at $ASTAGE, where their `<id>/` sit at the glob's depth.
run_gate() {
  local dir="$1"
  uv run --project "$HERE/../harness" bench sanitize-transcripts "$dir"
  uv run --project "$HERE/../harness" bench sanitize-artifacts "$dir"
  uv run --project "$HERE/../harness" bench sanitize-renders "$dir"
  uv run --project "$HERE/../harness" bench audit-transcripts "$dir" --quarantine
  uv run --project "$HERE/../harness" bench audit-artifacts "$dir"
  uv run --project "$HERE/../harness" bench audit-renders "$dir"
}

run_gate "$STAGE"
if [ -d "$ASTAGE" ]; then
  run_gate "$ASTAGE"
fi

echo "staged $count status:ok run(s) -> $STAGE  (skipped $skipped non-ok/malformed, $excluded curated out)"
echo "staged $archived archived run(s) -> $ASTAGE  ($archive_excluded curated out)"
