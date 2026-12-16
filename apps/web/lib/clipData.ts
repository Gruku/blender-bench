import type { ClipPanelSpec, ClipReference } from "./clipExport";

/**
 * Client-safe types + helpers shared between the sandbox server page (which
 * builds the index from the runs on disk) and the clip export dialog. No fs /
 * server-only so it crosses the server→client boundary and unit-tests in node.
 */

/** One run with exportable media for a (task, contestant). */
export type ClipRunInfo = {
  repaired?: boolean;
  task: string;
  contestant: string;
  /** Harness-first display label (contestantLabel). */
  label: string;
  /** GLB scene URL; image-only runs can still export final-render PNGs. */
  glbSrc: string | null;
  /** Hero render URL, or null (panel then renders without the inset). */
  renderUrl: string | null;
  /** The run's authored animation video (capture.video), or null/absent for a still run. */
  videoSrc?: string | null;
  cost: number | null;
  toolCalls: number | null;
  done: boolean;
  /** Contestant-level Bradley–Terry rating, or null when unrated. */
  rating: number | null;
  cameraSource: "model" | "auto" | null;
};

export type ClipTaskMeta = {
  id: string;
  title: string;
  prompt: string;
  /** The task's first reference image, shown in the clip's reference band. */
  reference?: ClipReference | null;
};

/** Shared cost, rating and tool-call chips. */
export function chipsForRun(info: ClipRunInfo): string[] {
  return [
    info.cost === null ? "cost —" : `$${info.cost.toFixed(2)}`,
    info.rating === null ? "unrated" : `rating ${Math.round(info.rating)}`,
    info.toolCalls === null ? "tools —" : `${info.toolCalls} tool calls`,
  ];
}

/** Build the exporter panel spec (label + hero + chips) for one run. */
export function panelSpecFrom(info: ClipRunInfo): ClipPanelSpec {
  return { glbSrc: info.glbSrc, renderUrl: info.renderUrl, videoSrc: info.videoSrc ?? null, label: info.label, chips: chipsForRun(info) };
}

/** Look up the ok run for a (task, contestant), or null. */
export function findRun(index: ClipRunInfo[], task: string, contestant: string): ClipRunInfo | null {
  return index.find((r) => r.task === task && r.contestant === contestant) ?? null;
}
