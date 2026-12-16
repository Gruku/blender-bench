// User intent: start the background run-sync and content-sync engines with the dev server (Node runtime only; the
// edge runtime and the production build never sync).
export async function register() {
  // Keep this exact positive-guard shape: webpack inlines NEXT_RUNTIME per bundle and only drops
  // the import from the edge bundle in this form (an early return still bundles node:crypto).
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startRunSync } = await import("./lib/runSyncEngine");
    startRunSync();
    const { runSyncEligible } = await import("./lib/runSyncEngine");
    if (runSyncEligible()) {
      const { startSplatFeeder } = await import("./lib/splatFeeder");
      startSplatFeeder();
    }
    const { startContentSync } = await import("./lib/contentSyncEngine");
    startContentSync();
    // Warm the runs scan at boot so the first visitor does not pay for it.
    if (process.env.NODE_ENV === "production") {
      const { listRuns } = await import("./lib/runsData");
      setImmediate(() => {
        try {
          listRuns();
        } catch {
          /* warm-up only */
        }
      });
    }
  }
}
