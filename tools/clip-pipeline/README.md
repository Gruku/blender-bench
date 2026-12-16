# Comparison clips

The clip tool drives the local sandbox in headless Chromium. It needs existing runs. Replace the sample task and models in `comparisons/comparisons.yaml` with ones available in your sandbox.

From the repository root, after installing the web dependencies, run

```sh
cd tools/clip-pipeline
npm ci
npm test
npx playwright install chromium
node export-clips.mjs --dry-run
```

Check the output names, then omit `--dry-run` to render. Use `--formats png` for stills only. MP4 export requires FFmpeg.
