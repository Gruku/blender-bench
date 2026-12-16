// User intent: one answer, used everywhere in the Eval Lab, to "which runner is this run or job on?":
// the same short name and the same filter key for the dev PC ("Local") and each remote runner.

/** Filter/mark key for the dev PC itself: its own runs/ folder and any console on 127.0.0.1. */
export const LOCAL_RUNNER = "local";
/** Filter value that shows every runner. */
export const ALL_RUNNERS = "all";

export type RegistryRunner = { id: string; name: string; url: string };

export function isLoopbackUrl(url: string): boolean {
  try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname); } catch { return false; }
}

/** The key a registered runner files its runs and jobs under: "local" for any loopback console. */
export function runnerKey(runner: { id: string; url: string }): string {
  return isLoopbackUrl(runner.url) ? LOCAL_RUNNER : runner.id;
}

/** Short display name: "Local" for this PC, otherwise the runner's name without a trailing "(hub)". */
export function runnerLabel(runner: { name: string; url: string }): string {
  if (isLoopbackUrl(runner.url)) return "Local";
  return runner.name.replace(/\s*\((?:hub|lan)\)\s*$/i, "").trim() || runner.name;
}

/** Label for a mark key, from the registry; unknown ids (a runner since removed) keep their id. */
export function labelForKey(key: string, runners: RegistryRunner[]): string {
  if (key === LOCAL_RUNNER) return "Local";
  const runner = runners.find((entry) => entry.id === key);
  return runner ? runnerLabel(runner) : key;
}

/**
 * Where a run was made. A run the dev PC's sync copied down names its runner (synced_from);
 * otherwise a remote runner holding it made it; otherwise it was made on this PC.
 */
export function ranOnKey(
  run: { synced_from?: string | null; holders?: { id: string; loopback: boolean }[] },
  runners: RegistryRunner[],
): string {
  if (run.synced_from) {
    const source = runners.find((entry) => entry.id === run.synced_from);
    return source ? runnerKey(source) : run.synced_from;
  }
  const remote = (run.holders ?? []).find((holder) => !holder.loopback);
  return remote ? remote.id : LOCAL_RUNNER;
}

/** Filter options: All, then Local (when a local console is registered or local runs exist), then each remote runner. */
export function runnerFilterOptions(runners: RegistryRunner[], extraKeys: Iterable<string> = []): { key: string; label: string }[] {
  const keys: string[] = [];
  const add = (key: string) => { if (!keys.includes(key)) keys.push(key); };
  for (const runner of runners) if (isLoopbackUrl(runner.url)) add(LOCAL_RUNNER);
  for (const key of extraKeys) if (key === LOCAL_RUNNER) add(LOCAL_RUNNER);
  for (const runner of runners) if (!isLoopbackUrl(runner.url)) add(runner.id);
  for (const key of extraKeys) add(key);
  return [{ key: ALL_RUNNERS, label: "All" }, ...keys.map((key) => ({ key, label: labelForKey(key, runners) }))];
}

export const matchesRunner = (filter: string, key: string) => filter === ALL_RUNNERS || filter === key;
