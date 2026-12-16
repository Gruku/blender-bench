# Run a comparison you can reproduce

## Add a contestant

Open **Eval Lab** on Station and use the contestant editor, or edit `harness/contestants.yaml` while the queue is idle. Start with an entry that uses the same provider route. For example, append an entry inside the existing `contestants` list, replacing the model with an available OpenRouter model.

```yaml
  - slug: my-first-model
    model: vendor/model-id
    vision: false
```

Use a unique slug for each configuration. Set vision only if the selected endpoint accepts images. Some model families use a direct provider instead. Check the [console reference](../apps/console/README.md) and run `uv run bench doctor` from `harness`. Never put credentials in the YAML.

## Author a task

1. Copy `tasks/smoke-cube.md` to `tasks/three-arches.md`. Preserve the benchmark canary and separator. Change the ID to `three-arches` and give it a descriptive title.
2. Replace the prompt with “Build a stone bridge with exactly three open arches. Show it from the riverbank so the openings are easy to count.” This gives voters one objective check and leaves style open.
3. Keep the task in calibration until the prompt, budget and camera work. Read the [task conventions](../tasks/CONVENTIONS.md) before adding references or changing an existing prompt version. Record the source and license for every asset.
4. From `harness` run `uv run bench run --task three-arches --contestant my-first-model --dry-run`. Check the resolved prompt and budget. Verify the task is present on every worker you select.

## Compare two models

Choose one regular task (for example `stylized-chest`), two distinct contestants and the same mode, task version and budget. Confirm both endpoints and spending limits before submitting. For a CLI preview from `harness` run

```sh
uv run bench run --task stylized-chest --contestant glm-5.2 --dry-run
uv run bench run --task stylized-chest --contestant my-first-model --dry-run
```

Remove `--dry-run` for paid execution, one run at a time. Alternatively select the task and contestants in Eval Lab and queue a batch. Check each result for a finished render and inspect the transcript for errors. Record the model ID, harness version, budget and provider together.

Open the local voting site from Station. Eligible results from different contestants on the same task can be compared anonymously. If no pair appears, check task eligibility, finished artifacts and whether both results are in the site's `runs/` directory. Keep a separate copy of `data/votes.jsonl` before experimenting with ratings.

The Bradley–Terry model estimates relative strength from pairwise choices. A larger difference predicts more wins for the higher-rated contestant. A few votes on one task say little about performance across categories. Report the task mix and vote counts with any ranking.

## Share a result

- **Viewer** — inspect the run's available outputs first. A scene-only task may have no GLB. For GLB processing see [the optimizer](../tools/glb-optimize/README.md). For optional splat jobs check the worker's installed tools, GPU and scratch storage in the [runner guide](runner/README.md) before queueing.
- **Video** — choose three completed contestants in the local sandbox, edit `comparisons/comparisons.yaml` and follow the [clip pipeline](../tools/clip-pipeline/README.md). Preview the selection with `node export-clips.mjs --dry-run` before rendering.
- **Local leaderboard** — from `apps/web` run `npm ci`, `npm run build` and `npm run start -- --hostname 127.0.0.1`. Open http://127.0.0.1:3000. Keep operator tools private. Review rights, prompts, filenames and metadata before sharing any output. Never distribute raw operator state.
- **Contribute** — run the [component tests](../CONTRIBUTING.md) and include a minimal reproduction with synthetic data. Report sensitive problems through [Security](../SECURITY.md).
