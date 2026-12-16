import { expect, it } from "vitest";
import { paginate } from "./pagination";
it("bounds gallery output and clamps invalid/out-of-range pages", () => {
  const all = Array.from({ length: 60 }, (_, i) => i);
  expect(paginate(all, "2")).toEqual({ page: 2, pages: 3, items: all.slice(24, 48) });
  for (const input of [undefined, "0", "-1", "NaN", "Infinity", "2.5"]) expect(paginate(all, input).page).toBe(1);
  expect(paginate(all, "100").items).toEqual(all.slice(48));
  expect(paginate([], "100")).toEqual({ page: 1, pages: 1, items: [] });
});
