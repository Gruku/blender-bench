import { afterEach, expect, it, vi } from "vitest";
import { productionCache } from "./productionCache";
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
it("reuses production snapshots, refreshes on expiry and isolates keys", () => {
  vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("BENCH_DEV", ""); vi.useFakeTimers();
  const cache = productionCache<number>(5000);
  const read = vi.fn(() => 42);
  expect(cache("runs", read)).toBe(42); cache("runs", read); expect(read).toHaveBeenCalledTimes(1);
  cache("other", read); expect(read).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(5000); cache("runs", read); expect(read).toHaveBeenCalledTimes(3);
});
it("keeps operator/development reads live", () => {
  vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("BENCH_DEV", "1");
  const cache = productionCache(5000); const read = vi.fn(() => 1);
  cache("a", read); cache("a", read); expect(read).toHaveBeenCalledTimes(2);
});
it("does not cache errors and evicts old keys", () => {
  vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("BENCH_DEV", "");
  const cache = productionCache<number>(5000, 1);
  expect(() => cache("a", () => { throw Error("disk"); })).toThrow("disk");
  expect(cache("a", () => 1)).toBe(1); cache("b", () => 2); expect(cache("a", () => 3)).toBe(3);
});
