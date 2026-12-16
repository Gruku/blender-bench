"use client";
import { useEffect, useMemo, useState } from "react";
import {
  ClipExporter,
  exportRenderComparison,
  downloadBlob,
  type ClipSpec,
  type ClipFormat,
  type ClipFraming,
  type PreservedView,
} from "@/lib/clipExport";
import { clipFilename, clipReproCommand, taskIntersection } from "@/lib/clipLayout";
import { findRun, panelSpecFrom, type ClipRunInfo, type ClipTaskMeta } from "@/lib/clipData";
import { useViewerSync } from "./ViewerSyncContext";

export type ClipModel = { slug: string; label: string };

type Phase =
  | { kind: "idle" }
  | { kind: "running"; done: number; total: number; task: string; note: string; ratio: number }
  | { kind: "done"; count: number }
  | { kind: "error"; message: string };

/**
 * Retro export dialog: pick formats, pick which shared-scene clips to render, and
 * export them sequentially in the browser. Single export = just the current
 * scene checked; batch = several. All rendering is client-side (three.js offscreen
 * + WebM/GIF encoders in ClipExporter); one WebGL context serves the whole batch
 * and per-clip resources are disposed between clips.
 */
export default function ClipExportDialog({
  models,
  currentTask,
  clipTasks,
  clipIndex,
  framing = "subject",
  initialZoom = 1,
  onClose,
}: {
  models: [ClipModel, ClipModel];
  currentTask: string | null;
  clipTasks: ClipTaskMeta[];
  clipIndex: ClipRunInfo[];
  /** Framing for panels with no preserved view — see ClipFraming. */
  framing?: ClipFraming;
  /** Close-up magnification the ZOOM control opens on (?zoom= in the URL). */
  initialZoom?: number;
  onClose: () => void;
}) {
  const [a, b] = models;
  const titleById = useMemo(() => new Map(clipTasks.map((t) => [t.id, t.title])), [clipTasks]);
  const metaById = useMemo(() => new Map(clipTasks.map((t) => [t.id, t])), [clipTasks]);

  // Tasks where BOTH selected models have an ok run — the batch checklist.
  const shared = useMemo(() => taskIntersection(clipIndex, a.slug, b.slug), [clipIndex, a.slug, b.slug]);

  const [webm, setWebm] = useState(true);
  const [gif, setGif] = useState(true);
  const [png, setPng] = useState(false);
  // Off by default: the stock 3/4 PREVIEW orbit is the neutral, comparable look,
  // and preserving the view is a deliberate act. Opting in is also what stamps the
  // parameters onto the frames.
  const [preserveView, setPreserveView] = useState(false);
  // Close-up magnification over the fit-to-panel default. Most scenes want 1x;
  // landscapes (a village on a big ground slab) need a crop before the models'
  // actual work is legible at all. Stamped on the frames when it isn't 1x.
  const [zoom, setZoom] = useState(initialZoom);
  const sync = useViewerSync();
  // Only offer the option when both panes can actually be read (a pane still
  // loading its GLB has no pose yet), rather than showing a control that silently
  // does nothing. Readability lives in three.js state that React cannot see, and
  // a GLB can finish loading while the dialog sits open, so poll for it rather
  // than sampling once during render — otherwise the checkbox stays stuck on
  // "unavailable" until some unrelated re-render happens to free it.
  const [viewsReadable, setViewsReadable] = useState(false);
  useEffect(() => {
    if (!sync) return;
    const check = () =>
      setViewsReadable(Boolean(sync.readView(a.slug)?.pose && sync.readView(b.slug)?.pose));
    check();
    const timer = window.setInterval(check, 400);
    return () => window.clearInterval(timer);
  }, [sync, a.slug, b.slug]);
  const [checked, setChecked] = useState<Set<string>>(
    () => new Set(currentTask && shared.includes(currentTask) ? [currentTask] : shared.slice(0, 1)),
  );
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [copied, setCopied] = useState(false);

  /**
   * The pipeline command that reproduces exactly what this dialog is about to
   * render. A clip exported by hand is otherwise unrepeatable — the zoom that
   * looked right lives only in whoever clicked it. Copy this into
   * comparisons/comparisons.yaml, or run it as-is.
   */
  const reproCommand = useMemo(() => {
    const task = currentTask && checked.has(currentTask) ? currentTask : [...checked][0];
    if (!task) return null;
    const selected = [...(webm ? ["webm"] : []), ...(gif ? ["gif"] : []), ...(png ? ["png"] : [])];
    return `${clipReproCommand(task, a.slug, b.slug, webm || gif ? zoom : 1)}${selected.length ? ` --formats ${selected.join(",")}` : ""}`;
  }, [currentTask, checked, a.slug, b.slug, zoom, webm, gif, png]);

  const copyRepro = async () => {
    if (!reproCommand) return;
    try {
      await navigator.clipboard.writeText(reproCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const running = phase.kind === "running";
  const formats: (ClipFormat | "png")[] = [...(png ? (["png"] as const) : []), ...(webm ? (["webm"] as const) : []), ...(gif ? (["gif"] as const) : [])];
  const canExport = !running && formats.length > 0 && checked.size > 0;

  /** This pane's live view, or null if it is gone or its GLB has not loaded. */
  const viewFor = (slug: string): PreservedView | null => {
    const snap = sync?.readView(slug);
    return snap?.pose ? { pose: snap.pose, mode: snap.settings.mode, wire: snap.settings.wire } : null;
  };

  const toggleTask = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function runExport() {
    const tasks = shared.filter((t) => checked.has(t));
    // Snapshot the panes ONCE, up front. The views are read from the live
    // viewports, and a batch takes minutes — re-reading per clip would let a
    // stray orbit halfway through silently change what later clips look like.
    // The poses are relative to each pane's framing, so they stay meaningful when
    // applied to the other scenes in the batch.
    const views: [PreservedView | null, PreservedView | null] = preserveView
      ? [viewFor(a.slug), viewFor(b.slug)]
      : [null, null];
    let exporter: ClipExporter | null = null;
    let produced = 0;
    try {
      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        const infoA = findRun(clipIndex, task, a.slug);
        const infoB = findRun(clipIndex, task, b.slug);
        if (!infoA || !infoB) continue;
        const title = titleById.get(task) ?? task;
        const setNote = (note: string, ratio: number) =>
          setPhase({ kind: "running", done: i, total: tasks.length, task: title, note, ratio });

        const spec: ClipSpec = {
          title,
          prompt: metaById.get(task)?.prompt ?? "",
          reference: metaById.get(task)?.reference ?? null,
          panels: [
            { ...panelSpecFrom(infoA), view: views[0] },
            { ...panelSpecFrom(infoB), view: views[1] },
          ],
          framing,
          zoom,
        };
        if (png) {
          setNote("loading final renders…", 0);
          downloadBlob(await exportRenderComparison(spec), clipFilename(task, a.slug, b.slug, "png"));
          produced++;
        }
        if (!webm && !gif) continue;
        exporter ??= new ClipExporter();
        setNote("loading scenes…", 0);
        const clip = await exporter.prepare(spec, (p) =>
          setNote(p.phase === "load" ? "loading scenes…" : "encoding…", p.ratio),
        );
        try {
          for (const fmt of formats) {
            if (fmt === "png") continue;
            setNote(`encoding ${fmt.toUpperCase()}…`, 0);
            const blob = await clip.encode(fmt, (p) => setNote(`encoding ${fmt.toUpperCase()}…`, p.ratio));
            downloadBlob(blob, clipFilename(task, a.slug, b.slug, fmt));
            produced++;
          }
        } finally {
          clip.dispose();
        }
      }
      setPhase({ kind: "done", count: produced });
    } catch (err) {
      setPhase({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    } finally {
      exporter?.dispose();
    }
  }

  return (
    <div className="clip-overlay" role="dialog" aria-modal="true" aria-label="Export comparison">
      <div className="clip-win">
        <div className="clip-title">
          <span>Export comparison</span>
          <button className="clip-x" onClick={onClose} disabled={running} aria-label="close">
            ✕
          </button>
        </div>
        <div className="clip-body">
          <div className="clip-vs">
            <span className="clip-model">{a.label}</span>
            <span className="clip-vs-x">vs</span>
            <span className="clip-model">{b.label}</span>
            {framing === "turntable" && (
              <span className="clip-hint">harness turntable framing</span>
            )}
          </div>

          <div className="clip-section">
            <span className="clip-lbl">Format</span>
            <label className="clip-check">
              <input type="checkbox" checked={png} onChange={() => setPng((v) => !v)} disabled={running} />
              Final renders PNG <span className="clip-hint">1080×1920 · full final images, original framing</span>
            </label>
            <label className="clip-check">
              <input type="checkbox" checked={webm} onChange={() => setWebm((v) => !v)} disabled={running} />
              WebM video <span className="clip-hint">12s · 1080×1920 · 360° turntable</span>
            </label>
            <label className="clip-check">
              <input type="checkbox" checked={gif} onChange={() => setGif((v) => !v)} disabled={running} />
              Animated GIF <span className="clip-hint">(large) · 5s loop · 1080×1920</span>
            </label>
          </div>

          <div className="clip-section" hidden={!webm && !gif}>
            <span className="clip-lbl">GIF / video view</span>
            <label className="clip-check">
              <input
                type="checkbox"
                checked={preserveView && viewsReadable}
                onChange={() => setPreserveView((v) => !v)}
                disabled={running || !viewsReadable || (!webm && !gif)}
              />
              Preserve current view
              <span className="clip-hint">
                {viewsReadable
                  ? "each panel keeps its zoom, height and shading, and starts its turntable at the angle you left it — stamped on the frames"
                  : "unavailable until both viewports have loaded"}
              </span>
            </label>
            {!preserveView && framing === "subject" && (
              <div className="clip-zoom">
                <span className="clip-lbl">Close-up</span>
                {[1, 1.25, 1.5, 2, 3].map((z) => (
                  <button
                    key={z}
                    className={`b4-btn${Math.abs(zoom - z) < 0.01 ? " on" : ""}`}
                    onClick={() => setZoom(z)}
                    disabled={running}
                  >
                    {z}×
                  </button>
                ))}
                <span className="clip-hint">
                  {Math.abs(zoom - 1) < 0.01
                    ? "the whole model fits the panel"
                    : "crops in past the set — stamped on the frames"}
                </span>
              </div>
            )}
            {preserveView && viewsReadable && checked.size > 1 && (
              <div className="clip-note">
                Batch: the view you set up now is applied to every clip. Each scene is
                framed by its own model first, so the framing carries across — but only
                the current scene is one you have actually looked at.
              </div>
            )}
          </div>

          <div className="clip-section">
            <div className="clip-list-hd">
              <span className="clip-lbl">Scenes ({shared.length} shared)</span>
              <span className="clip-list-tools">
                <button className="b4-btn" onClick={() => setChecked(new Set(shared))} disabled={running}>
                  ALL
                </button>
                <button className="b4-btn" onClick={() => setChecked(new Set())} disabled={running}>
                  NONE
                </button>
              </span>
            </div>
            {shared.length === 0 ? (
              <div className="clip-empty">these two models share no scene with runs</div>
            ) : (
              <div className="clip-list">
                {shared.map((id) => (
                  <label key={id} className="clip-check">
                    <input
                      type="checkbox"
                      checked={checked.has(id)}
                      onChange={() => toggleTask(id)}
                      disabled={running}
                    />
                    {titleById.get(id) ?? id}
                    {id === currentTask ? <span className="clip-hint">current</span> : null}
                  </label>
                ))}
              </div>
            )}
          </div>

          {reproCommand && (!preserveView || (!webm && !gif)) && (
            <div className="clip-section">
              <span className="clip-lbl">Reproduce</span>
              <div className="clip-repro">
                <code>{reproCommand}</code>
                <button className="b4-btn" onClick={copyRepro} disabled={running}>
                  {copied ? "COPIED" : "COPY"}
                </button>
              </div>
              <span className="clip-hint">
                same clip from the command line — record it in comparisons/comparisons.yaml to keep it
              </span>
            </div>
          )}

          {phase.kind === "running" && (
            <div className="clip-progress">
              <div className="clip-prog-row">
                {phase.done + 1}/{phase.total} — {phase.task}: {phase.note}
              </div>
              <div className="clip-bar">
                <div className="clip-bar-fill" style={{ width: `${Math.round(phase.ratio * 100)}%` }} />
              </div>
            </div>
          )}
          {phase.kind === "done" && (
            <div className="clip-note ok">Exported {phase.count} file{phase.count === 1 ? "" : "s"}. Check your downloads.</div>
          )}
          {phase.kind === "error" && <div className="clip-note err">Export failed: {phase.message}</div>}
        </div>

        <div className="clip-actions">
          <button className="b4-btn" onClick={onClose} disabled={running}>
            CLOSE
          </button>
          <button className="b4-btn on clip-go" onClick={runExport} disabled={!canExport}>
            {running ? "EXPORTING…" : `EXPORT ${checked.size > 1 ? `${checked.size} COMPARISONS` : "COMPARISON"}`}
          </button>
        </div>
      </div>
    </div>
  );
}
