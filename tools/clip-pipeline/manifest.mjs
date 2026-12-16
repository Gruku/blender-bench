// User intent: the per-scene framing decisions behind every published comparison
// clip must live in a file, not in a chat log — this module turns that file into
// the exact list of clips to render, and is the piece worth unit-testing.

/**
 * Expand a parsed manifest into a flat, fully-resolved clip list.
 *
 * Resolution order per field is defaults → set → clip, so a set can pin the
 * matchup once and a single scene can still say "this one needs 1.5x". Every
 * returned clip carries its own `set` and output directory, because the whole
 * point is that a rerun months later lands the same files in the same places.
 *
 * Throws on a malformed manifest rather than silently rendering something else:
 * a clip that quietly picks the wrong model is worse than no clip.
 */
export function expandManifest(manifest, filter = {}) {
  if (!manifest || typeof manifest !== "object") throw new Error("manifest is empty or not a mapping");
  const defaults = manifest.defaults ?? {};
  const sets = manifest.sets ?? {};
  if (!Object.keys(sets).length) throw new Error("manifest has no `sets`");

  const out = [];
  for (const [setName, set] of Object.entries(sets)) {
    if (filter.set && filter.set !== setName) continue;
    if (!set || typeof set !== "object") throw new Error(`set "${setName}" is not a mapping`);
    const clips = set.clips ?? [];
    if (!Array.isArray(clips)) throw new Error(`set "${setName}": \`clips\` must be a list`);

    clips.forEach((clip, i) => {
      const where = `set "${setName}" clip #${i + 1}`;
      if (!clip || typeof clip !== "object") throw new Error(`${where} is not a mapping`);
      const task = clip.task ?? set.task;
      // A 4-way clip names `models`; a clip-level `models` replaces the set's a/b,
      // and a set-level `models` applies only to clips that give neither a nor b.
      const clipPair = clip.a !== undefined || clip.b !== undefined;
      if (clip.models !== undefined && clipPair) throw new Error(`${where} gives both \`models\` and \`a\`/\`b\``);
      const models = clip.models ?? (clipPair ? undefined : set.models);
      const a = models ? models[0] : (clip.a ?? set.a);
      const b = models ? models[1] : (clip.b ?? set.b);
      if (!task) throw new Error(`${where} has no \`task\``);
      if (models !== undefined) {
        if (!Array.isArray(models) || (models.length < 3 || models.length > 5) || !models.every((m) => typeof m === "string" && m)) {
          throw new Error(`${where} (${task}) \`models\` must list exactly 3, 4 or 5 contestant slugs`);
        }
        if (new Set(models).size !== models.length) throw new Error(`${where} (${task}) \`models\` has a duplicate slug`);
      } else {
        if (!a || !b) throw new Error(`${where} (${task}) needs both \`a\` and \`b\` contestant slugs`);
        if (a === b) throw new Error(`${where} (${task}) compares "${a}" with itself`);
      }
      if (filter.task && filter.task !== task) return;

      const zoom = pick(clip.zoom, set.zoom, defaults.zoom, 1);
      if (typeof zoom !== "number" || !(zoom > 0)) throw new Error(`${where} (${task}) has a non-positive zoom: ${zoom}`);
      const framing = pick(clip.framing, set.framing, defaults.framing, "subject");
      if (framing !== "subject" && framing !== "turntable") {
        throw new Error(`${where} (${task}) has unknown framing "${framing}" (expected subject or turntable)`);
      }
      let formats = pick(filter.formats, clip.formats, set.formats, defaults.formats, ["mp4", "png"]);
      if (!Array.isArray(formats) || !formats.length) throw new Error(`${where} (${task}) has no formats`);
      for (const f of formats) {
        if (!["mp4", "gif", "webm", "png"].includes(f)) throw new Error(`${where} (${task}) has unknown format "${f}"`);
      }
      if (models) {
        // 4-way clips have no webm. A --formats override aimed at the 2-way clips
        // just narrows them; an authored webm is an error.
        if (filter.formats) {
          formats = formats.filter((f) => f !== "webm");
          if (!formats.length) return;
        } else if (formats.includes("webm")) {
          throw new Error(`${where} (${task}) is a 4- or 5-way clip: formats can be mp4, gif and png, not webm`);
        }
      }

      out.push({
        set: setName,
        outDir: set.out ?? setName,
        task,
        a,
        b,
        models: models ?? null,
        zoom,
        framing,
        formats,
        // Free-text rationale for the zoom, kept beside the clip so the next
        // person doesn't re-derive it by exporting four times.
        why: clip.why ?? set.why ?? "",
      });
    });
  }

  if (filter.set && !Object.keys(sets).includes(filter.set)) {
    throw new Error(`no set named "${filter.set}" (have: ${Object.keys(sets).join(", ")})`);
  }
  return out;
}

function pick(...candidates) {
  for (const c of candidates) if (c !== undefined && c !== null) return c;
  return undefined;
}

/** Lowercased token used in clip filenames — mirrors apps/web/lib/clipLayout.ts. */
export function sanitizeToken(s) {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
}

/** The filename the web exporter will produce for a clip — mirrors clipFilename. */
export function clipFilename(task, a, b, ext) {
  return `blenderbench__${sanitizeToken(task)}__${sanitizeToken(a)}-vs-${sanitizeToken(b)}.${ext}`;
}

/** Filename of a 4- or 5-way clip: `blenderbench__<task>__<s1>-vs-<s2>-vs-<s3>-vs-<s4>.<ext>`. */
export function clipFilenameMulti(task, models, ext) {
  return `blenderbench__${sanitizeToken(task)}__${models.map(sanitizeToken).join("-vs-")}.${ext}`;
}

/** The filename a manifest clip renders to, 2-way or 4-way. */
export function filenameForClip(clip, ext) {
  return clip.models ? clipFilenameMulti(clip.task, clip.models, ext) : clipFilename(clip.task, clip.a, clip.b, ext);
}

/**
 * The /sandbox URL that reproduces a clip's framing interactively. Also what the
 * export dialog offers to copy, so a clip seen on the site and a clip rendered by
 * the pipeline are reachable from the same string. A 4-way clip has no dialog
 * form: its URL is the task's page, which carries the models in its picker.
 */
export function sandboxUrl(baseUrl, clip) {
  if (clip.models) {
    return `${baseUrl}/sandbox?task=${encodeURIComponent(clip.task)}${clip.formats?.every(f => f === "png") ? "&view=2d" : "&view=both"}`;
  }
  const who = `${encodeURIComponent(clip.a)},${encodeURIComponent(clip.b)}`;
  const framing = clip.framing === "turntable" ? "&framing=turntable" : "";
  const view = clip.formats?.every(f => f === "png") ? "&view=2d" : "&view=both";
  return `${baseUrl}/sandbox?task=${encodeURIComponent(clip.task)}&who=${who}&zoom=${clip.zoom}${framing}${view}`;
}

/**
 * Parse argv into {filter, flags}. Kept dependency-free and pure so the CLI
 * surface is testable without spawning a browser.
 */
export function parseArgs(argv) {
  const opts = {
    set: null,
    task: null,
    zoom: null,
    a: null,
    b: null,
    zooms: null,
    baseUrl: null,
    dryRun: false,
    contactSheet: false,
    missing: false,
    software: false,
    concurrency: 1,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case "--set": opts.set = next(); break;
      case "--formats": opts.formats = next().split(","); break;
      case "--task": opts.task = next(); break;
      case "--a": opts.a = next(); break;
      case "--b": opts.b = next(); break;
      case "--zoom": opts.zoom = Number(next()); break;
      case "--zooms": opts.zooms = next().split(",").map(Number); break;
      case "--base-url": opts.baseUrl = next().replace(/\/$/, ""); break;
      case "--dry-run": opts.dryRun = true; break;
      case "--contact-sheet": opts.contactSheet = true; break;
      case "--missing": opts.missing = true; break;
      case "--software": opts.software = true; break;
      case "--concurrency": opts.concurrency = Number(next()); break;
      case "-h": case "--help": opts.help = true; break;
      default: throw new Error(`unknown argument "${arg}" (try --help)`);
    }
  }
  if (opts.zoom !== null && !(opts.zoom > 0)) throw new Error("--zoom must be a positive number");
  if (opts.formats && opts.formats.some(f => !["png", "gif", "webm", "mp4"].includes(f))) throw new Error("--formats must be mp4, png, gif and/or webm");
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error("--concurrency must be a whole number >= 1");
  if (opts.zooms && opts.zooms.some((z) => !(z > 0))) throw new Error("--zooms must all be positive numbers");
  return opts;
}

/**
 * An ad-hoc clip from CLI flags alone, for a matchup not (yet) in the manifest —
 * the shape the export dialog's copyable command produces. Returns null when the
 * flags don't fully specify one, so the caller falls back to the manifest.
 */
export function clipFromArgs(opts) {
  if (!opts.task || !opts.a || !opts.b) return null;
  return {
    set: opts.set ?? "adhoc",
    outDir: opts.set ?? "adhoc",
    task: opts.task,
    a: opts.a,
    b: opts.b,
    zoom: opts.zoom ?? 1,
    framing: "subject",
    formats: opts.formats ?? ["mp4"],
    why: "",
  };
}

/** Every file a clip renders, as [format, filename] pairs. */
export function outputFiles(clip) {
  return clip.formats.map((f) => [f, filenameForClip(clip, f)]);
}

/**
 * `--missing`: a clip is skipped only when ALL of its output files already exist
 * (a half-rendered clip is rendered again whole). `exists` takes the filename.
 */
export function clipComplete(clip, exists) {
  return outputFiles(clip).every(([, name]) => exists(name));
}

/** Group clips by task, in first-seen order: one browser page serves all of a task's clips. */
export function groupByTask(clips) {
  const groups = new Map();
  for (const c of clips) {
    if (!groups.has(c.task)) groups.set(c.task, []);
    groups.get(c.task).push(c);
  }
  return [...groups.entries()].map(([task, list]) => ({ task, clips: list }));
}

/** Formats rendered by pulling frames from the page and encoding with ffmpeg. */
export const FFMPEG_FORMATS = ["mp4", "gif"];

/**
 * Whether a clip renders through the page's frame hook rather than the site's
 * EXPORT CLIP dialog: every multi-model clip, and any 2-way clip that wants a
 * format other than legacy webm (png and ffmpeg video both come from the hook).
 */
export function usesHook(clip) {
  return Boolean(clip.models) || clip.formats.some((f) => f !== "webm");
}
