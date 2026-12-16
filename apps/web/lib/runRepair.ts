export type RunRepair = { at: string; changes: string[] };

/** A repaired artifact must not reuse a browser's cached original. */
export function repairedAssetUrl(src: string | null, repair?: RunRepair): string | null {
  return src && repair ? `${src}${src.includes("?") ? "&" : "?"}repair=${encodeURIComponent(repair.at)}` : src;
}

/** Read explicit operator provenance, never infer a repair from success status. */
export function readRunRepair(value: unknown): RunRepair | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || typeof v.at !== "string" || !Array.isArray(v.changes)) return undefined;
  const changes = v.changes.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 20);
  return changes.length ? { at: v.at, changes } : undefined;
}
