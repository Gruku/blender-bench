/** Small bounded cache for read-only snapshots, never personalized page output.
 * Development stays live. A failed refresh is not cached. */
export function productionCache<T>(ttlMs: number, limit = 8) {
  const entries = new Map<string, { until: number; value: T }>();
  return (key: string, read: () => T): T => {
    if (process.env.NODE_ENV !== "production" || process.env.BENCH_DEV === "1") return read();
    const now = Date.now();
    const entry = entries.get(key);
    if (entry && now < entry.until) return entry.value;
    const value = read();
    if (entries.size >= limit) entries.delete(entries.keys().next().value!);
    entries.set(key, { value, until: now + ttlMs });
    return value;
  };
}
