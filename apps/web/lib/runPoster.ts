import "server-only";
// User intent: the SPLAT view opens on the run's hero image, so pages hand it a ~200 byte inline LQIP of that image
// (painted with the HTML, before any image request lands). One place maps a run to its hero file and its LQIP.
import path from "node:path";
import { peekPosterLqip } from "./imageVariants";
import { runsDir, type RunSummary } from "./runsData";

/** Absolute path of the hero render (first render file) of a run that has a splat; null for runs without one. */
function heroFile(run: Pick<RunSummary, "id" | "renderFiles" | "hasSplat">): string | null {
  return run.hasSplat && run.renderFiles[0] ? path.join(runsDir(), run.id, "renders", run.renderFiles[0]) : null;
}

/** Cached LQIP now, background encode on a miss (pages never wait on a PNG decode). */
export function peekRunPosterLqip(run: Pick<RunSummary, "id" | "renderFiles" | "hasSplat">): string | null {
  const file = heroFile(run);
  return file ? peekPosterLqip(file) : null;
}
