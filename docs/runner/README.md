# Blender Bench Runner

Extract the full Windows package to a writable folder on an isolated desktop.
First setup requires internet. Use one connection method per machine.

- **Hub** — open bench-runner.exe, enter your own HTTPS Hub URL and the unique
  worker token, choose this folder and click Connect. In Station open Eval Lab,
  add the Hub URL followed by /r/ and the worker ID, then supply the separate
  operator token. The Hub must be one you trust to deliver software updates.
- **Trusted LAN** — follow the steps below. Keep the token and local state private.

Model-generated Python runs with your permissions. Use a disposable environment,
remove personal data and limit provider spending before launching evaluations.

## LAN setup

The portable runner keeps Blender, the serial eval queue, provider API keys,
and generated artifacts on a second Windows PC. The controller PC runs only the
loopback Next.js Eval Lab and reaches the runner over the local network.

## Runner PC

1. Extract `blender-bench-runner-windows.zip`.
2. Double-click `start-runner.cmd` in the extracted folder (or run it from a
   terminal). It launches the setup script with `-ExecutionPolicy Bypass`, so
   it works even though the extracted files carry the Mark-of-the-Web and
   Windows would otherwise refuse the unsigned `.ps1`.
3. Keep the window open. Copy one printed LAN URL and the pairing token.

Running the PowerShell script directly also works:

       powershell -ExecutionPolicy Bypass -File .\setup-and-start-runner.ps1

The script uses Blender 5.3 on every runner so results stay comparable
(`$RequiredBlenderVersion` in the script; other installs are left alone), installs
Blender 5.3.0 and uv with WinGet when missing, and creates
two frozen Python 3.11 environments: one for the Eval Lab backend and one from
Blender Lab's official `blender-1.0.0.mcpb`. It verifies and extracts the
official `mcp-1.0.0.zip` Blender extension, configures the absolute MCP bridge
command, optionally adds a Private-network firewall rule, and starts the
authenticated runner on port 8765.

The official addon and server bundles are downloaded during setup and
verified by SHA-256. No Blender addon installation and no third-party
`blender-mcp` PyPI package are used. Full/3D evals start Blender with
`--factory-startup --online-mode`, load the official addon runtime without
changing the operator's Blender profile, and stop it after each eval.

Rerun `start-runner.cmd` (or the script) to start it again. Options pass
through the launcher too:

    .\setup-and-start-runner.ps1 -BlenderExe "D:\Blender\blender.exe" -Port 9000
    .\setup-and-start-runner.ps1 -ResetCredentials
    .\setup-and-start-runner.ps1 -SkipFirewall

Optional job tools come from `runner-tools.json` (pinned version + SHA-256):
portable Node for GLB optimization, and for Gaussian-splat previews (the
`splat` job) Brush v0.3.0 in `.runner\tools\brush` and splat-transform
3.12.0 in `.runner\tools\splat-transform`. A failed install disables only the
job types that need the tool (the runner answers 409 naming it). A splat job
keeps its renders and the raw PLY (hundreds of MB per run) on the runner; put
them on a data disk once with:

    .\setup-and-start-runner.ps1 -SplatWorkDir D:\bench-splat

The 4D-splat trainer (`ftgs`: openftgs on CUDA PyTorch, plus the CUDA toolkit 12.8 and the MSVC
build tools gsplat compiles with) is the one tool that is **not** installed by setup, in two parts:

1. **Once, by a person, elevated.** The CUDA toolkit and the MSVC build tools are system software
   that needs an administrator, and the runner starts unelevated (nobody is there to answer a UAC
   prompt). On the runner PC open PowerShell with *Run as administrator* and run
   `powershell -NoProfile -ExecutionPolicy Bypass -File install-ftgs-prereqs.ps1` (from the
   runner folder; `-DryRun` shows what is present and needs no administrator). It installs the CUDA
   toolkit components only (never the display driver, no reboot) and the VCTools workload; about
   6-10 GB downloaded, 12 GB on disk, 25-50 min. Idempotent.
2. **On demand, no administrator.** The first `splat-4d-probe` job installs the venv (CUDA PyTorch,
   openftgs, gsplat) with `install-ftgs.ps1` and compiles gsplat once to check it (about 4-5 GB, 10 GB
   on disk, 15-45 min); `install-runner-tools.ps1 -Ftgs` does it ahead. The install marker is written
   only after that compile check passes. If part 1 was not done, the job stops at once with a
   `blocked` verdict naming the command. A `reinstall` job parameter rebuilds the venv from scratch.

Until then the capabilities report lists `ftgs` as missing, and the job type still accepts jobs.

The runner does not prompt for any API key. A new install starts in a
degraded but pairable state. Full agentic runs open Blender's GUI, so start the
runner from a logged-in desktop session rather than a Windows service.

## Remote control over SSH (Scheduled-Task bridge)

Full/agentic evals open Blender GUI windows, so the runner must live in the
logged-on desktop session — which an SSH session cannot reach directly. The
bridge: a Scheduled Task registered with an Interactive logon and no trigger.
`schtasks /run` (which SSH sessions *can* call) starts it on the desktop.

One-time, on the runner PC (elevated PowerShell, from the extracted folder):

    powershell -ExecutionPolicy Bypass -File .\register-runner-task.ps1

Then, on the runner (or through SSH):

    powershell -ExecutionPolicy Bypass -File .\runner-ctl.ps1 start|stop|restart|status|logs

From the dev machine, `scripts\runner-remote.ps1` wraps all of it over SSH,
plus per-file deploys (repo paths are mapped to the package layout):

    .\scripts\runner-remote.ps1 status
    .\scripts\runner-remote.ps1 restart
    .\scripts\runner-remote.ps1 logs -Tail 120
    .\scripts\runner-remote.ps1 deploy harness/blenderbench/runners/oneshot.py
    .\scripts\runner-remote.ps1 register        # one-time task registration

`stop` kills the whole process tree (uv → uvicorn → Blender), falling back to
whatever owns the listen port when no pidfile exists (e.g. a runner started by
double-click before the task existed). Task-started runners log to
`.runner\logs\runner-<timestamp>.log`. The task only starts while the runner
user is logged on to the desktop — keep that session logged in (auto-logon is
the usual choice for a dedicated bench PC).

## Controller PC

In Station, open http://127.0.0.1:3001/dev/evals. Alternatively, from a source checkout run

    .\scripts\start-eval-ui.ps1

Open `http://127.0.0.1:3000/dev/evals`, choose RUNNER CONNECTION, paste the
runner URL/token, and click SAVE & TEST. In the same panel, save the provider
keys you need: SAVE OPENROUTER KEY for OpenRouter-routed models, SAVE
ANTHROPIC KEY for `anthropic/*` models, which call the Anthropic API directly,
SAVE OPENAI KEY for `openai/*` models, which call the OpenAI Responses API
directly, and SAVE GOOGLE KEY (a Gemini API key, `AIza…`) for `google/*` models,
which call the Gemini API directly. (Only ids the vendor API itself serves go direct; OpenRouter-only ids
such as `openai/gpt-oss-120b` or `:beta` variants use the OpenRouter key. The
contestant list shows each model's route.) Each route needs its own key; there is no fallback between them. Keys
are not stored on the controller; the runner protects each with current-user
Windows DPAPI (`.runner/openrouter-key.dpapi`, `.runner/anthropic-key.dpapi`,
`.runner/openai-key.dpapi`, `.runner/google-key.dpapi`) and reuses it after restart. The Anthropic key is
loaded into the runner's `BLENDERBENCH_ANTHROPIC_API_KEY` and the OpenAI key
into `BLENDERBENCH_OPENAI_API_KEY`, and the Google key into `BLENDERBENCH_GOOGLE_API_KEY`, the bench-only variables the harness
prefers over `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_API_KEY`;
the runner drops any of those general keys it inherits, so a stray key on the
runner PC can never replace one saved here. (On a controller or dev machine,
set `BLENDERBENCH_ANTHROPIC_API_KEY` / `BLENDERBENCH_OPENAI_API_KEY` in the
user environment to give the bench its own keys; `ANTHROPIC_API_KEY` /
`OPENAI_API_KEY` are the fallbacks.)

Google models can instead run on **Vertex AI**, which the panel does not
configure: on the runner PC (as the runner's Windows user) run
`gcloud auth application-default login` (or point `GOOGLE_APPLICATION_CREDENTIALS`
at a service-account key file) and set `BLENDERBENCH_GOOGLE_CLOUD_PROJECT`
(plus optionally `BLENDERBENCH_GOOGLE_CLOUD_LOCATION`, default `global`) in the
user environment. A saved Gemini API key wins over the project unless
`BLENDERBENCH_GOOGLE_BACKEND=vertex` forces Vertex AI (`=gemini-api` forces the
key). Each run records the backend that served it as `provider_backend`.

Health reports Blender, official Blender MCP v1.0.0, the OpenRouter, Anthropic,
OpenAI and Google credentials, and queue readiness separately; one provider key is enough for
the runner to report ready. Static health does not open Blender; the per-eval socket
handshake remains the live MCP check.

The default runner URL is plain HTTP. Use it only on a trusted Private LAN: the
pairing token authenticates requests but does not encrypt the API keys or other
traffic. Put HTTPS in front of the runner on any network you do not fully trust.

The UI-only script does not start local FastAPI or Blender processes. The
controller stores pairing data in gitignored local state. The runner keeps its
own task snapshot and runs directory; task and result synchronization between
PCs is not automatic.
