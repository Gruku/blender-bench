# Blender Bench

How well can a model build a scene in Blender? Blender Bench runs the same tasks with different models and agent configurations. People compare two anonymous results at a time. The leaderboard fits Bradley–Terry ratings to their votes.

[Hosted leaderboard](https://blenderbench.realityreprojector.com/) · [First run and Station](docs/start.md) · [Distributed workers](docs/distributed.md) · [Design an experiment](docs/experiments.md)

[![Two anonymous Blender renders of a Roman temple side by side for voting](assets/blender-bench.png)](https://blenderbench.realityreprojector.com/)

## Choose a download

[Download the public preview](https://github.com/Gruku/blender-bench/releases/tag/v0.1.0-preview.1) · [Vote](https://blenderbench.realityreprojector.com/vote) · [Gallery](https://blenderbench.realityreprojector.com/gallery)

| Package | Where it runs | First action |
| --- | --- | --- |
| Blender-Bench-Station-Windows.zip | Windows controller | Extract and run **start-station.cmd** |
| Blender-Bench-Runner-Windows.zip | Windows worker | Open **bench-runner.exe** for Hub or **start-runner.cmd** for LAN |
| Blender-Bench-Hub-Linux | Linux x86-64 relay | [Create a private configuration](docs/distributed.md#option-b--your-own-hub) |

Verify downloads against SHA256SUMS. The Windows packages contain the same executable in different layouts. First setup requires internet. Keep downloads, source and your own private runtime files separate.

## Preview a task without spending money

Install Git, [uv](https://docs.astral.sh/uv/) and Python 3.11 or newer. From the repository root, run

```sh
cd harness
uv sync --locked
uv run bench run --task smoke-cube --contestant glm-5.2 --dry-run
```

Check the prompt and the five-call budget. This preview needs no provider key or Blender installation.

## Run an evaluation

**Model-written Python runs with your account's permissions.** Use a disposable machine or VM with a graphical desktop, no personal files, restricted network access and a limited provider budget. Factory startup isolates Blender preferences only. Prompts, images and tool results may be sent to a provider.

1. Install Blender 5.1 or newer. In `harness/config.local.toml`, set `blender_exe` to the absolute executable path, for example `blender_exe = "/opt/blender/blender"`. The checked-in default targets Windows and Blender 5.3.
2. From `harness`, run `uv run python -m blenderbench.mcp_assets`. This downloads the official Blender Lab MCP 1.0.0 extension and server bundle and checks their SHA-256 digests. Setup installs the bundle’s locked dependencies in a separate Python 3.11 environment and checks the server handshake.
3. Set `OPENROUTER_API_KEY` in your process environment for the GLM example. Check availability and pricing with the provider. Other contestants may use direct providers and their own keys. Run `uv run bench doctor` to check the installation. It reports missing credentials for other configured routes too.
4. Repeat the preview command without `--dry-run` to start a **paid** run. Blender opens on the desktop. Run one evaluation at a time.

## Browse and compare

From `apps/web` with Node.js 22, run `npm ci` and `npm run dev -- --hostname 127.0.0.1`. Open http://127.0.0.1:3000. This source distribution includes neither production runs nor votes. The gallery starts empty. Generate eligible runs for two contestants on the same task to compare them. Local artifacts live in `runs/` and votes in `data/votes.jsonl`.

For the optional run console, run `uv sync --locked` and `uv run uvicorn console.app:app --host 127.0.0.1 --port 8765` from `apps/console`. The console controls the local machine. Keep it private. Distributed runners require a hub you operate. Replace the example hub address before connecting.

See [Contributing](CONTRIBUTING.md) for tests and [Security](SECURITY.md) for reporting and data handling.

For optional Windows runner publishing, set these variables in the operator process before starting the UI. Use your own hub URL (BB_HUB_URL), SSH destination (BB_SSH_HOST), remote updates directory (BB_REMOTE_DIR), SSH key path (BB_SSH_KEY) and local staging directory (BB_SCRATCH_ROOT). Keep these values outside the repository.

## Licensing

- [MIT](LICENSE) covers original software.
- The viewer patch includes code from PlayCanvas 2.24.2. See the [PlayCanvas MIT notice](LICENSE-PLAYCANVAS).
- [CC BY 4.0](LICENSE-DATA) covers original task descriptions, prompts and benchmark datasets explicitly released by Blender Bench under that license. Credit Blender Bench, link the source and license, and describe changes. No rights to third-party model outputs are implied.
- Reference images and scans retain their own terms. See each directory under [task assets](tasks/_assets) for credits, including Solip Park / Playable Concepts, Cleveland Museum of Art, Smithsonian Open Access and Poly Haven. The runner fonts include their OFL notices. The viewer installs decoder files from Three.js. Blender Lab MCP is separately distributed under GPL-3.0-or-later.

The [Sintel concept painting](tasks/_assets/concept-to-model/SOURCES.md) by David Revoy / Blender Foundation and [Viking artwork](tasks/_assets/mobile-hero-from-concept/SOURCES.md) by Solip Park / Playable Concepts use CC BY 3.0. Their source notes describe the adaptations. The [armor and museum scans](tasks/_assets/exo-limb/SOURCES.md) and [Poly Haven timber texture](tasks/_assets/generator-matched-material/SOURCES.md) use CC0.

Please keep benchmark prompts out of training corpora.
