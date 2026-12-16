#!/usr/bin/env bash
# User intent: copy a run's published splat artifacts into the publish stage from ONE allowlist
# (deploy/splat-publish-allowlist.txt), so model.ply and the training datasets can never ship and the
# list cannot drift from the viewer's contract. Sourced by publish-runs.sh; tested from apps/web.
#
#   stage_splat <run_dir> <stage_run_dir>
#
# A run ships splat/ only when its streamed LOD is complete enough to open (lod/lod-meta.json exists):
# a half-built or failed run publishes nothing under splat/.

_STAGE_SPLAT_ALLOWLIST="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/splat-publish-allowlist.txt"

stage_splat() {
  local src="${1%/}/splat" dst="${2%/}/splat" line entry
  [ -f "$src/lod/lod-meta.json" ] || return 0
  mkdir -p "$dst"
  while IFS= read -r line || [ -n "$line" ]; do
    entry="${line%%#*}"
    entry="${entry//[[:space:]]/}"
    [ -n "$entry" ] || continue
    case "$entry" in
      */)
        if [ -d "$src/$entry" ]; then
          mkdir -p "$dst/$entry"
          cp -r "$src/$entry." "$dst/$entry"
        fi
        ;;
      *)
        if [ -f "$src/$entry" ]; then
          cp "$src/$entry" "$dst/$entry"
        fi
        ;;
    esac
  done < "$_STAGE_SPLAT_ALLOWLIST"
  # The LOD tree is streamed .json/.webp/.sog only; anything else in it (a leftover .ply) never ships.
  if [ -d "$dst/lod" ]; then
    find "$dst/lod" -type f ! \( -name '*.json' -o -name '*.webp' -o -name '*.sog' \) -delete
  fi
  return 0
}
