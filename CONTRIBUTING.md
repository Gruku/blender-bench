# Contributing

Start with the dry run in the README. For a bug, include the OS, Blender version, exact steps and a minimal sanitized example. Keep pull requests focused and describe how you tested them.

| Directory | Checks |
| --- | --- |
| harness | `uv sync --locked`, `uv run python -m blenderbench.mcp_assets`, then `uv run pytest -q` |
| apps/console | After the harness asset setup, `uv run pytest -q` |
| apps/web | `npm ci`, `npm test`, then `npm run build` |

For a task, start from `tasks/smoke-cube.md`. Pick a unique ID, specify outputs and budget, preserve the benchmark canary and preview the prompt. Include sources, permission terms and changes for every asset. Explain any change that affects comparability with earlier results.

Contribute only work you can share under the applicable license in the README. Follow the [code of conduct](CODE_OF_CONDUCT.md).

On Windows put Git for Windows’ bin directory first on PATH for the staging tests. WSL bash does not recognize drive-letter paths.

The optional Windows runner tests use `cargo test --locked` in `apps/runner`. The GPU snapshot baselines are private and are excluded from this distribution. For the clip tool, follow its [setup guide](tools/clip-pipeline/README.md).

## Keys and personal details

GitHub checks every push with `uv run bench scan-public` (run from `harness`). It looks for API keys and personal details in every file version, commit message and author address. In tests, write `fake-google-key` instead of a key-shaped string, or build the shape at runtime (`"hf_" + "0" * 40`). Reviewed exceptions live in `.public-scan-allow`.

To check before pushing, run `git config core.hooksPath .githooks` once and list your own private terms, one regular expression per line, in `~/.blender-bench/private-markers.txt`.
