// User intent: make the "time to first scene" path measurable (QA scripts read
// performance.getEntriesByName("sl:*")) without any cost or risk in production.
export function mark(name: string, detail?: unknown): void {
  try {
    if (typeof performance !== "undefined" && !performance.getEntriesByName(name).length) performance.mark(name, { detail });
  } catch {
    /* marks are advisory */
  }
}
