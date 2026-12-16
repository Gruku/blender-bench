<!-- User intent: how to run the web-GLB optimizer; kept out of apps/web so it never enters the Docker build. -->
# glb-optimize

Node tool behind `uv run bench optimize-glb` (from `harness/`). Adds, next to each run's raw GLBs:
`scene.web.glb`, `scene.preview.web.glb`, `scene.proxy.glb` and `glb_optimize.json` (source sha, sizes, tool version).

    npm install        # once
    uv run bench optimize-glb [--run <id>] [--force] [--runs-root <primary runs/>]

Settings and measurements: `docs/design/2026-11-19-glb-web-optimization.md`.
