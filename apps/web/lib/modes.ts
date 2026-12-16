/** Run modes — the judging dimension of a benchmark run. */
export const RUN_MODES = ["full", "oneshot", "3d"] as const;
export type RunMode = (typeof RUN_MODES)[number];

export const MODE_LABELS: Record<RunMode, string> = {
  full: "Full",
  oneshot: "One-shot",
  "3d": "3D-only",
};

export function isRunMode(value: unknown): value is RunMode {
  return typeof value === "string" &&
    (RUN_MODES as readonly string[]).includes(value);
}

/** Explicit mode when valid, else the pre-migration harness fallback. */
export function deriveMode(rawMode: unknown, harness: unknown): RunMode {
  if (isRunMode(rawMode)) return rawMode;
  return harness === "oneshot" ? "oneshot" : "full";
}

/** NUL-separated key matching the codebase's collision-safe pair keys. */
export function contestantModeKey(contestant: string, mode: RunMode): string {
  return `${contestant}\u0000${mode}`;
}

export function parseContestantModeKey(
  key: string,
): { contestant: string; mode: RunMode } {
  const separator = key.indexOf("\u0000");
  const mode = key.slice(separator + 1);
  if (separator < 0 || !isRunMode(mode)) {
    throw new Error(`invalid contestant-mode key: ${key}`);
  }
  return { contestant: key.slice(0, separator), mode };
}
