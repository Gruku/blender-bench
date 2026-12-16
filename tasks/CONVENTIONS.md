# Task Authoring Conventions

How benchmark tasks in this directory are written and rated.

## File start

A task file's first line must be `id: <task-id>` (or `---`). The console and runners treat any other first line as documentation and skip the file, so a user-intent comment goes on the lines after `id:`, never above it.

## Motto: easy to learn, hard to master

Every task should have a **simple, unambiguous floor** and an **open ceiling**:

- The **floor** is the one certain thing the task tests. State it precisely (exact
  counts, exact placement, exact loop length) so every model can reach a correct
  baseline and every voter can see when it wasn't reached. One task = one focused
  capability; don't stack orthogonal requirements (e.g. don't force a specific
  authoring technique on an animation task — judge the result, not the route).
- The **ceiling** is polish, named explicitly as invitation, not requirement:
  easing quality, falloff, composition, palette, material richness. This is where
  pairwise voting separates models that merely satisfied the prompt from models
  that mastered it.

Reference example: `loader-ring.md` v2 — floor = a 12-element ring with a seamless
traveling wave pulsing scale + material in phase; ceiling = easing, trailing falloff,
palette, title-screen composition.

## Difficulty rubric (1–5)

Rate against anchors, not vibes (normalization sweep 2026-07-14):

| D | Meaning | Anchor |
|---|---------|--------|
| 1 | Sanity check — one atomic capability, ~5 tool calls | smoke-cube |
| 2 | Single simple subject / known recipe | cabin-pond, loader-ring |
| 3 | Conventional multi-element work or one complex prop | wave-grid, worn-boot |
| 4 | Many required elements or precise technical coordination | robotic-arm, spaceship |
| 5 | Frontier — character anatomy, organic likeness, novel pipelines (NPR, sims) | ramen-samurai, space-cowboy-duel |

## Other conventions

- **Categories** are free strings (`harness/blenderbench/tasks.py`). Reuse the
  existing set — modeling, scene, animation, procedural, materials, geonodes,
  character, sculpt, npr — unless a task genuinely opens a new axis.
- **Rigidity** (1–5): how tightly the prompt pins the outcome. Higher rigidity =
  more comparable results; lower = more creative spread. A focused floor usually
  means rigidity ≥ 3.
- **`prompt_version`**: bump (v1 → v2 …) whenever the prompt body changes meaning;
  runs record the version they used. The root `tasks/<id>.md` file is always the
  latest runnable prompt; immutable prior bodies live in
  `tasks/_versions/<id>/vN.md`. Don't silently rewrite prompts in place or edit a
  historical snapshot. The dev task editor archives the current body and creates
  the next version on save.
- **Budgets**: `tool_calls` sized to the floor, not the ceiling — mastery must fit
  the same budget.

## `default_view` (2d | 3d)

Which view the web viewer opens first. Optional; absent means inferred by
`tasks/_default_views.json` (first match wins: `capture`, then `category`, then
`fallback`): video/geonodes capture and animation/materials/npr/lighting categories
open on the **2d** hero render, everything else on the **3d** viewer. Set it
explicitly only when the inference is wrong, e.g. a `scene` task judged as a single
rendered frame (`mood-flip`, `one-frame-story`, `book-cover`). Resolved by
`resolve_default_view` (harness/blenderbench/tasks.py) and `resolveDefaultView`
(apps/web/lib/tasksData.ts); both are pinned by
`apps/web/lib/__fixtures__/defaultViewCases.json`.

## `deliverable` (scene | glb)

What the task hands in, and so what the web's **AUTO** view opens on, and which outputs a run gets. Optional; absent
means `scene`. Outputs are decided in ONE place, `harness/blenderbench/outputs.py` `outputs_for(task)` (ruled
2026-11-30): **a splat for every task** (of the whole Blender scene, ground and context included), **a GLB only for
`deliverable: glb`** (just the `export` collection, as the model exported it; with the optimize-glb companions of that raw file, and
no `scene.preview.glb` bake: ruled 2026-11-30, the bake is legacy because it would hide exactly what the task tests), **video wherever the task captures animation** (`capture: video`), and later a 4D splat for animated
tasks (`splat4d` hook, not built). A `scene` task writes no `scene.glb`, no bake and no optimize-glb companions;
its voting needs a finished ok splat; a `glb` task is judged on its GLB, the splat being an extra view that does not
gate voting. **A task that captures video (`capture: video`, animated geonodes, an animate variant) is judged on its video**
(ruled 2026-12-02): its runs are votable on `status: ok` with no splat, and its pairs need not share a 3D medium. It still gets
a splat as an extra view, and AUTO opens on the VIDEO. One rule decides all of this, `TaskOutputs.gates_vote_on_splat` in
`outputs.py`, mirrored by `taskOutputs(deliverable, capturesVideo)` / `taskCapturesVideo` in `apps/web/lib/autoView.ts`;
both are pinned by `apps/web/lib/__fixtures__/taskOutputsCases.json` and `taskCapturesVideoCases.json`. The vote gate is ONE switch, `SPLAT_GATE_MODE` in `apps/web/lib/voteSplatGate.ts` (`all` | `new` | `off`,
default `new`: only runs started on/after `SPLAT_GATE_CUTOFF`, 2026-11-30T00:00Z; old runs stay votable until their splats
are backfilled); changing it is a code edit plus a web deploy. Scene-task pairs are dealt only when both runs show the same
3D medium (both have a done+ok splat, or neither has one and both share the GLB/2D fallback), so a blind pair never mixes
a splat with a GLB.

- `scene` (default): the deliverable is a Blender scene, judged in the scene. AUTO opens the run's **SPLAT** view when
  the run has a finished splat of ok quality (`splat/status.json` stage `done`, quality `ok`); until then AUTO
  falls back to the `default_view` below (GLB 3D, then 2D), and a run page left open offers SPLAT, without switching
  the view under the user, once the splat lands.
- `glb`: the deliverable is a game-ready exported GLB. AUTO opens the GLB 3D view of that file, splat or not; SPLAT
  stays one click away (it is a splat of the whole scene, not just the export collection).

Write `deliverable: glb` only where the task text itself demands an exported `.glb` / game asset, and then the text
must also say what goes in the `export` collection (below). Scoring ignores the field; it steers AUTO and the GLB export. On a vote pair or a compare page
AUTO uses the splat only when **every** slot has a ready one, so the two sides always show the same kind of view.
`default_view` keeps its job for everything that is not the splat (2D hero vs GLB 3D; table in
`tasks/_default_views.json`); `deliverable` decides only whether AUTO prefers the splat. Resolved by
`load_task` (harness/blenderbench/tasks.py) and `parseTaskFile` (apps/web/lib/tasksData.ts); edited in Task Studio.

**The `export` collection (glb tasks).** A `deliverable: glb` task's text tells the model to put the game asset in a
collection named exactly `export`, in a short "Export." paragraph beside its production rules (see
`stylized-chest`, `mobile-hero`): which named objects go in (for characters the mesh, any separate gear meshes and
the armature, whose actions export with it), and that everything else (ground, lights, cameras, helpers, a SOURCE
scan, COLLISION hulls) stays outside. Capture then writes `scene.glb` from that
collection and its children only (meshes, armatures, empties, animation; collection instances keep their geometry;
no cameras or lights), via `harness/blenderbench/blender/glb_export.py`. The collection is matched case-insensitively.
When it is missing or holds no geometry the whole scene is exported (the fallback), and
`metrics.json` `capture.glb_export` records which happened:
`{collection: "export" | null, objects, triangles, fallback, reason?: "missing" | "empty"}` (absent on scene tasks
and older runs). Adding the Export paragraph to an existing task bumps `prompt_version`; for the six game-asset tasks it
was judged COMPATIBLE (`prompt_breaking: []`), since their earlier text already said the scene gets exported.

## Personality details

User ruling 2026-11-29: give every task one or two details that are simple to state and to see, yet add a lot of
personality. The model is goldfish: "a goldfish wearing a tiny gold crown, swimming in its aquarium." Write the
detail into the prompt (usually into the floor, so voters look for it), record it in an optional
`personality: "..."` frontmatter line (quote it; nothing in the runners reads it), Tasks are judged by votes; the
user ruled out automatic checks (2026-11-29), so don't add names or wording that exist only so a script could check
the detail.

## Frontmatter fields: `status`, `brief`, `skill`

- **`status:`** `active` (default when absent) | `calibration` | `archived`.
  - `archived`: retired from the focused lineup. Not offered for new runs in the
    console pickers or the Eval Lab matrix by default, and its runs are not dealt
    into new vote pairings. Existing runs, renders, ratings and the task page stay
    viewable (marked "Archived"); votes already cast keep counting.
  - `calibration`: hidden sanity set for checking new models and harness changes.
    Never voted, absent from default pickers (marked "Calibration"), but still
    runnable explicitly, e.g. `uv run bench run --task smoke-cube ...`.
  - Pickers expose a "show archived / calibration" toggle so retired tasks stay
    reachable on purpose. The dev Task Studio (`/dev/tasks`) lists each status in
    its own section.
- **`brief:`** (creative tasks) how open the prompt is: `oneliner | spec | open`.
- **`skill:`** (`suite: pipeline` tasks) which production skill the task exercises:
  `references | animation | nodes | hygiene`.

## Chained tasks: `depends_on`

- **`depends_on: <task-id>`** makes a task a later step of the same contestant's
  own pipeline (e.g. `robotic-arm-animate` depends on `robotic-arm`). The run opens
  a copy (`<run>/start/<task-id>.blend`) of that contestant's newest **status-ok**
  upstream run's `scene.blend` (archived runs never count), and `metrics.json`
  `inputs.depends_on` records the upstream `run_id`, mode and prompt version
  (`inputs.start_blend.sha256` hashes the copy).
- A launch with no such upstream run is refused, naming the task to run first.
  Console/Eval Lab batches order the upstream before its dependent for each
  contestant, so selecting both in one batch works.
- Chained tasks are agentic (`full` only) and can't also declare `start_blend`.
  The prompt should say the open scene is the model's own earlier result.
- **Animate steps are variants, not hand-written tasks.** Do not write a `<task>-animate`
  task file (`robotic-arm-animate` is archived for that reason); see the next section.

## Animate variants: `<task>~animate`

Every task that is not animated (`capture` is not `video`, no `animation:` block), not
`calibration` and not opted out gets a generated animated version, `<task>~animate`
(display: "<title> · animated"). It is never written as a task file: `blenderbench.task_variants.resolve_task`
builds it from the base task plus the shared template `tasks/_variants/animate.md`, and every
task-id lookup goes through that one resolver. A variant is a chained task (`depends_on` = its base)
with its own vote pool, so the same model that built the scene animates it.

- **Template** `tasks/_variants/animate.md` (frontmatter like a task, body with the slots `{base_title}`,
  `{hint_line}`, `{frames}`, `{fps}`). `template_version` is provenance; the variant's own prompt
  version is `animate_prompt_version` in the base task.
- **Per-task keys** (flat, in the *base* task's frontmatter, all optional): `animate_hint` one line saying
  what should move (becomes "What should move: ..."), `animate_frames` overrides the template's 120 frames
  (fps stays 24), `animate_prompt_version` / `animate_prompt_breaking` version the variant's composed prompt
  the way `prompt_version` / `prompt_breaking` do, `animate: false` opts the task out.
- **Status follows the base**: an `archived` base gives an archived variant (history viewable, no new launches).
- **Launching**: `uv run bench run --task <task>~animate --contestant <slug> [--source-run <run id>]`
  (`--dry-run` prints the plan and prompt and starts nothing); console `POST /api/runs` with `source_run`.
  Without a source the contestant's newest finished run of the base is used; a pinned source must be a
  status-ok, non-blank, non-archived run of the base by the same contestant, else the launch is refused with the reason.
- **Outputs**: video only (no GLB, no static splat; a 4D splat later). The capture records
  `no_motion` / `camera_only` in `capture_result.json` when nothing but a camera moves.
- `metrics.json` of a variant run: `task` = the variant id, `variant` = {kind, base_task, source_run_id,
  source_scene_sha256, source_finished_at, template_version, hint}, plus the usual `inputs.depends_on`.

## 3d-mode prompt variants

Tasks that list `3d` in their `modes:` frontmatter may add a 3d-mode prompt after a
line that is exactly `--- 3d ---` at the end of the body. Rules:

- **Same brief, no presentation.** The variant keeps the subject, every required
  element, and intrinsic materials (including emission that is part of the object) —
  and strips cameras, composition, lighting setups, backdrops, and "product shot"
  framing. Reframe the ceiling for judging in the round: the work must read from
  every angle. It relates to the base prompt the way `oneshot-v3` relates to
  `raw-v3`: one brief, mode-appropriate wording.
- **Fallback**: no `--- 3d ---` section → 3d runs use the base prompt verbatim
  (fine when the base is already presentation-free, e.g. smoke-cube).
- **Presentation-only tasks don't get `3d`.** If light transport or 2D image
  language *is* the task (light-through-glass, ramen-samurai), the mode is N/A —
  don't force a variant.
- **One `prompt_version` covers both bodies**: editing either the base or the 3d
  section is a meaning change and bumps the version.

## Fetched task inputs (large files)

Inputs too big for git (a high-res scan is tens to hundreds of MB) are downloaded at
setup from their public source. Per task, commit `tasks/_assets/<id>/fetch.yaml`:

- `license: {name, evidence_url}` and `source_page` — verify the licence on the
  source's own record and link it; refuse anything that is not clearly redistributable.
- `sources: [{name, url, sha256, extract?}]` — quote the sha256 (YAML reads bare hex
  like `1e5…` as a number). `extract: true` unzips into `_downloads/src<N>/`. Committed manifests are https-only.
- `outputs: [scene.blend]` — files the prep step must produce, relative to `_fetched/`.
- `prep_script: prep.py` — optional deterministic Blender script (a bare file name in the task's `_assets/<id>/` dir), run as
  `blender --factory-startup --background --python prep.py -- <downloads> <fetched>`.
  Document planted faults in its header; the model never sees that file.

`uv run bench fetch-assets [--task ID] [--force]` downloads into the gitignored
`_assets/<id>/_fetched/`, verifies checksums (a mismatch discards the file), extracts atomically (re-extracting a
stale or partial tree), runs the prep and stamps the result with the output hashes;
re-running is a no-op until the manifest or script changes or an output is modified.
**Disk:** the downloaded zip stays cached (so a re-prep needs no download); the extracted
tree, which can be several GB, is deleted after a successful prep. `--force` re-extracts
and re-preps. Runs open a per-run copy of `start_blend` (`<run>/start/`), never the original.
Point `start_blend`/`references` at `_assets/<id>/_fetched/<file>`: loading a task never
needs the file, only running does, and a missing one is refused with the fetch command.
