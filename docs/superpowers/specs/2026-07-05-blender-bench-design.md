# Blender-Bench — Design

**Date:** 2026-07-05
**Status:** Approved (amended after adversarial spec review, 2026-07-05)

## Purpose

A benchmark for how well LLMs use Blender, inspired by [minebench.ai](https://minebench.ai/). Models drive a live Blender instance through Blender MCP tool calls; their finished scenes go head-to-head in pairwise human voting that produces a rating leaderboard. The benchmark measures final results (creativity, 3D spatial reasoning, prompt fidelity) — process quality (tool-call reliability, cost, speed) is recorded as informational metadata, not scored.

The benchmark also compares **harnesses**: the same model driven by a raw API loop vs. Claude Code vs. OpenCode are distinct contestants.

## Decisions (locked)

| Decision | Choice |
| --- | --- |
| Scoring | Pure human pairwise voting → Bradley–Terry fit displayed on an Elo-like scale. Objective metrics recorded but informational only. |
| Voting | Local-first (owner votes, blind), architecture public-ready for later crowdsourcing. |
| Contestant unit | (model, harness) combo — leaderboard filterable by model or harness. |
| Model connection | OpenRouter-first with pluggable provider layer; CLI-agent adapters for harness contestants. |
| Visual feedback | Sighted where the model supports vision (per-contestant `vision` flag); sighted/blind is a labeled confound. |
| Capture | Category-aware, fully standardized for voting; model hero shots shown out-of-vote. |
| Runs per cell | 3 runs per (task, contestant), configurable; variance reported. |
| Harness language | Python (uv). Website: Next.js + SQLite. |
| Task authorship | User authors all tasks/prompts. |

## Platform constraints (Windows, blender-mcp)

blender-mcp refuses background mode (`blender -b`), and viewport screenshots require a live `VIEW_3D` area. There is no xvfb on Windows. Therefore:

- Every run is a **visible GUI Blender window**. Runs are serialized by default; parallelism is hard-capped at 2–3 concurrent instances, one MCP port each.
- Target Blender version: **5.1** (pinned in `harness/config.toml`). Every launch uses `--factory-startup`: user addons/preferences must never load — a user-installed blender-mcp copy starts a competing server, and third-party addons would taint benchmark runs (observed 2026-07-05 on this machine).
- Launch bootstrap: `blender --python bootstrap.py` opens a 3D viewport, starts the MCP server on an allocated free port, reports the port back, and passes a handshake health-check before the run counts as started.
- Headless/CI execution of real Blender runs is impossible; the Blender integration test is local-only (env-gated). CI uses a fully mocked MCP path.
- Per-run launch/teardown overhead is real (seconds each) and budgeted outside the run's wall clock.

## Monorepo layout

```
Blender-Bench/
├─ harness/              # Python (uv) — the eval suite
│  ├─ contestants.yaml   # contestant registry
│  └─ blenderbench/
│     ├─ runners/        # RawRunner (OpenRouter loop), ClaudeCodeRunner, OpenCodeRunner
│     ├─ blender/        # Blender lifecycle: bootstrap launch, port alloc, watchdog, capture
│     ├─ protocol/       # run orchestration, budgets, transcript recording
│     └─ cli.py          # bench run --task <id> --contestant <model>/<harness>
├─ tasks/                # user-authored tasks (YAML frontmatter + prompt)
├─ runs/                 # artifacts: <run-id>/transcript.jsonl, renders/, metrics.json, scene.blend
├─ data/votes.jsonl      # canonical append-only vote log
├─ apps/web/             # Next.js + SQLite — leaderboard, gallery, voting
└─ docs/
```

**Contract:** `runs/` + `data/votes.jsonl` are the source of truth. The web app's SQLite DB is a **pure derived cache**, rebuildable from them at any time. Plain files; no shared code between Python and TypeScript.

### Pinned artifact shapes

- **run-id:** `<task-id>__<model-slug>__<harness>__r<N>__<YYYYMMDD-HHMMSS>`
- **transcript.jsonl:** one event per line: `{ts, type: system_prompt|user|assistant|tool_call|tool_result|image|status, ...payload}`. CLI-agent transcripts are normalized into this shape by their runner's adapter.
- **metrics.json:** `{run_id, task, model, harness, status, done_declared, tool_calls, turns, tokens_in, tokens_out, cost_usd, duration_s, errors[], vision_used, images_delivered, asset_providers, capture: {...}}`. Fields a runner cannot provide are `null`, never 0. A billed-but-empty run is flagged by a sanity check.
- **vote record (votes.jsonl):** `{ts, task, run_a, run_b, winner: a|b|tie|both_bad, rater, session, presented_order, is_repeat, is_side_swap}`. `tie` added 2026-07-14; ties count 0.5/0.5 in the Bradley–Terry fit, `both_bad` is excluded from the fit (still recorded as a vote).

## Task format

```yaml
id: cabin-pond
title: Wooden cabin by a pond
category: scene          # scene | modeling | materials | animation | geonodes
difficulty: 2            # 1-4
capture: stills          # stills | video | geonodes (defaults by category)
budget: {tool_calls: 50, wall_clock_min: 30}   # optional overrides
assets: []               # external asset providers enabled for this task (default: none)
held_out: false          # reserved private subset for future public-phase integrity
blocks: scene-hygiene@start, done-protocol@end   # optional shared prompt blocks
---
A warm wooden cabin beside a pond, with a stone chimney, a small dock, and a few trees.
```

Tasks may specify a start `.blend` file; default is an empty scene. blender-mcp's external asset providers (PolyHaven, Hyper3D, Sketchfab) are **disabled by default**; enabling one is part of the task definition and recorded in run metadata.

**Prompt blocks (added 2026-07-14; harness composition change pending):** reusable prompt fragments live in `tasks/_blocks/<block-id>.md` (header `id`, `title`, `default_position: start|end`, then `---`, then body). A task's optional `blocks:` header is a comma-separated list of `<block-id>[@start|end]` (missing `@pos` uses the block's `default_position`; unknown ids are skipped with a visible warning). The effective prompt is composed deterministically: all `start` blocks (alphabetical by id) + blank line + task body + blank line + all `end` blocks (alphabetical). The web app displays this composed prompt today; the Python harness gets the matching composition separately.

## Run protocol

1. Fresh Blender instance per run via the bootstrap; empty scene (or task start file). **3 runs per (task, contestant)** by default.
2. **System prompt:** the neutral prompt ("you have Blender via these tools, build what the prompt asks, say DONE when finished") applies to RawRunner only. CLI harnesses inject their own scaffolding — that difference IS part of the contestant. Each run records the contestant's effective system prompt as metadata.
3. **Sighted where supported:** the screenshot tool is offered only to contestants with `vision: true` in the registry. Whether images were actually delivered is recorded. Sighted/blind is labeled on the leaderboard as a known confound.
4. **Budgets per runner type** (not comparable across harnesses, and not claimed to be):
   - RawRunner: tool-call cap (default 50) + wall clock (default 30 min).
   - CLI runners: turn cap + wall clock; graceful stop (request save/DONE) before hard kill so `scene.blend` isn't corrupted.
5. Run ends on DONE or budget exhaustion; `done_declared` is recorded and DONE-rate reported per contestant. All runs are retained and voted; contestant ratings pool all of a contestant's runs — run-to-run variance is part of the measurement, not something to cherry-pick away.
6. **Watchdog:** unresponsive MCP socket → hard-kill the Blender PID, reclaim/health-check the port before reuse. Distinct statuses: `ok`, `env_error`, `model_error`, `crash`, `hang`, plus `cancelled` (operator) and `refused` (the model declined; scene salvaged for inspection, never votable — web-launch-055). Crashed/failed runs are kept — a crash is data.
7. Everything recorded: full transcript, every tool call + result, tokens, cost, errors, duration → `metrics.json`.

## Capture (category-aware, standardized)

Capture is a **serialized post-run step** (never concurrent with live runs) with its own hard time budget; the fallback on overrun is a reduced-quality re-render. Engine pinned: **EEVEE (Next)**, fixed resolution/samples per category.

- **Voting pairs use standardized captures only.** The model's own hero render (if it set up camera/lighting) appears on the run-detail page, out of the vote.
- **Static tasks (scene/modeling/materials):** standardized turntable stills (4 angles + top, consistent framing, standard studio HDRI).
- **Animation:** the animation rendered to webm from a standard camera + turntable of the final frame.
- **Geometry nodes:** turntable of the result, node-tree screenshot as showcase artifact, and — where the task defines exposed parameters — a short parameter-sweep video proving procedurality.
- Always saved: final `scene.blend`.

## Runner abstraction

Contestant = `(model, harness)`, registered in `harness/contestants.yaml` with capability flags (`vision`, provider, cost source).

Interface: `run(task, mcp_endpoint, budget) → transcript + status`.

- **RawRunner:** OpenRouter tool-calling loop (pluggable provider layer for native SDKs later).
- **ClaudeCodeRunner:** `claude -p` subprocess with the Blender MCP server in its config; metrics from `--output-format json`.
- **OpenCodeRunner:** same pattern; fields OpenCode can't provide are `null`.

Each runner has a **metrics adapter** normalizing its native output into `metrics.json` and `transcript.jsonl`.

## Rating & data model

- Canonical data: `runs/` + append-only `data/votes.jsonl` (rater/session metadata from day one, for future anti-abuse filtering).
- SQLite tables (`contestants`, `tasks`, `runs`, `votes`, `ratings`) are derived and rebuildable.
- **Estimator: regularized Bradley–Terry** fit over the full vote log — order-invariant, with per-contestant confidence intervals — displayed on an Elo-like scale (anchor 1000). Not sequential Elo replay.
- **Both-bad votes** are excluded from the BT fit and surfaced as a per-contestant quality-floor failure rate next to the rating.
- **Per-category ratings are primary** (animation votes aren't commensurable with modeling votes). A global composite, if shown, states its weights explicitly.
- **Min-votes threshold:** contestants below it are greyed out as provisional.
- Matchup sampling: same task, two different contestants, fewest-voted pairs first; the sampler injects a fraction of duplicate and side-swapped pairs to measure rater self-consistency and position bias.

## Website (Next.js + SQLite)

- `/` — leaderboard: per-category ratings with confidence intervals, filter/group by model or harness; informational columns (cost, tool calls, failure rate, DONE-rate, quality-floor rate). Labeled **"single-rater, provisional"** until crowdsourced.
- `/vote` — **blind** side-by-side pairwise voting: no contestant labels, randomized A/B sides; stills / video / node-tree showcase by task type; A / B / both-bad.
- `/runs/[id]` — run detail: renders/video, hero shot, transcript viewer, metrics, node tree, contestant identity (revealed here, not at vote time).
- `/tasks` — task gallery with all results per task (held-out tasks excluded from public pages).
- Styling via frontend-design skill; house rules: no colored left rails, no hover motion, no box shadows.

## Error handling

- Blender fails to launch / MCP handshake fails → `env_error`, not counted against the contestant.
- Model/API failures → bounded retries in the runner; persistent failure → `model_error` (kept, shown, votable only if it produced output).
- Hang/crash → watchdog kill, `hang`/`crash` status, port reclaimed.
- Budget exhaustion → graceful stop, capture whatever exists; the run competes as-is.

## Testing

- Harness: unit tests for protocol/budget logic and metrics adapters; one integration test running a trivial task against real local Blender with a scripted fake model (no API cost) — **local-only, env-gated**; CI uses a mocked MCP path.
- Rating: BT fit unit-tested against known vote logs (including both-bad and repeat/swap records); matchup sampler tested for coverage and repeat-injection rate.

## Phasing

1. **P1 — pipeline proof:** Blender bootstrap/lifecycle + watchdog + RawRunner; one model, one task, end-to-end, artifacts in `runs/`.
2. **P2 — capture + contestants:** standardized capture (stills/video/geonodes), Claude Code + OpenCode adapters, contestant registry, 3-runs-per-cell orchestration.
3. **P3 — website:** leaderboard, blind voting, BT ratings, run detail.
4. **P4 — public (later, out of scope now):** deploy, hosted DB, crowdsourced voting, anti-abuse (vote metadata already captured), held-out task rotation.
