# Your first Blender Bench run

**Want to see results?** Visit the [hosted leaderboard](https://blenderbench.realityreprojector.com/). Your own installation starts empty. Runs and votes stay separate from the public site.

| Goal | Start here |
| --- | --- |
| Read a prompt without spending money | [Free preview](#free-preview) |
| Control experiments on Windows | [Station](#station-on-windows) |
| Add another PC | [Runner and Hub](distributed.md) |
| Build a task, compare models or make a clip | [Experiments](experiments.md) |

## Free preview

In the source tree or extracted Station folder, install Python 3.11 and [uv](https://docs.astral.sh/uv/). Open a terminal there.

```powershell
cd harness
uv sync --locked
uv run bench run --task smoke-cube --contestant glm-5.2 --dry-run
```

Look for `smoke-cube`, the request for a two-meter cube and a budget of five tool calls. No Blender, API key or model charge is involved. Keep this terminal in `harness` for the first evaluation.

## Station on Windows

1. Use a disposable Windows x64 desktop. Install Git, Node.js 22 with npm, uv and Python 3.11. Verify the ZIP hash against `SHA256SUMS` with `Get-FileHash .\Blender-Bench-Station-Windows.zip`. Extract to a short writable path like `C:\Bench`.
2. Double-click **start-station.cmd**. The first launch installs dependencies from the lockfiles and builds the site. Leave the launcher running. The portable launcher selects its own folder, keeps LAN access off and skips optional GPU tool installation. It writes `.runner/portable.toml` on first launch. If you move the folder, update the checkout path in that file.
3. Wait for **Site** and **Console** to come up. Open [Eval Lab](http://127.0.0.1:3001/dev/evals). Station serves the website on port 3001 and manages a local console on 8766. The standalone development server in the README uses different ports.
4. To run on another computer, [pair a worker](distributed.md). Otherwise install Blender locally and follow the steps below. Use **Quit** after the queue drains.

**Building from source?** Install Rust with the MSVC toolchain and Visual Studio C++ Build Tools. Run `npm ci` in `apps/web`, then `uv sync --locked` in `apps/console`. From the repository root run `.\scripts\install-station.ps1`. Select the root containing `apps` and `tasks` if asked. The installed version can also install optional processing tools. Use a Git checkout for source updates and publishing.

![Station checkout picker with an example path](images/station-setup-760.png)

The desktop pictures in these guides use example data. Version labels can differ from your download.

## Read the Eval Lab screen

![Eval Lab with 62 of 70 tasks shown and no provider keys](images/eval-lab.png)

This fresh installation has **0/4 keys**. A degraded status is expected before setup. Open **Runner & Keys** at the top right to find **Runner Connection**. Use **Models** to configure contestants, then return to **Run**. Each cell pairs a model with a task. Select a few cells first and check the queue count before launching. **Show archived / calibration** reveals the smoke task. The screenshot uses temporary local ports.

## First evaluation

**Model-generated code can read files and run programs as you.** Use an isolated desktop without personal files, restrict network access and apply a provider spending limit. Factory startup only isolates Blender preferences. Providers may receive prompts, images and tool results.

1. Install Blender 5.3 on the execution PC. If needed, put `blender_exe = "C:/Program Files/Blender Foundation/Blender 5.3/blender.exe"` in `harness/config.local.toml`, adjusting the path to your installation.
2. From `harness` run `uv run python -m blenderbench.mcp_assets`. It downloads and checks the official Blender Lab MCP bundles. Run `uv run bench doctor` and check Blender and MCP. Missing keys for unrelated providers are expected.
3. Check that the example model is still available and review pricing. Supply `OPENROUTER_API_KEY` through your terminal's environment using your secret manager. Run doctor again. Keep keys out of task files, screenshots and Git.
4. **This command spends money.** Run `uv run bench run --task smoke-cube --contestant glm-5.2`. Let the Blender window complete its work. Run only one evaluation at a time on each PC.
5. Inspect the new folder in `runs/` for the scene, render and transcript. Check the cube visually. This is a calibration task. Use a regular task for [a comparison](experiments.md).

### If something fails

- **Site never starts** — check Station's Build log, Node version and free space. Run `npm ci` again from `apps/web` after closing Station.
- **No console** — check the Console log and port 8766. Avoid starting a second console on that port.
- **No model access** — a terminal's environment only reaches programs started from it. Supply the key on the actual worker. Restart a local Station from the configured terminal when idle.
- **No results** — confirm the selected worker, checkout and run directory. Remote artifacts can remain on the worker.
