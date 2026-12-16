// User intent: guard that the remembered bone-overlay choice round-trips and survives blocked storage.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { BONES_PREF_KEY, readBonesPref, writeBonesPref } from "./bonesPref";

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("bones preference", () => {
  it("defaults to off and round-trips", () => {
    expect(readBonesPref()).toBe(false);
    writeBonesPref(true);
    expect(window.localStorage.getItem(BONES_PREF_KEY)).toBe("1");
    expect(readBonesPref()).toBe(true);
    writeBonesPref(false);
    expect(readBonesPref()).toBe(false);
  });

  it("survives storage being blocked", () => {
    const blocked = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    };
    vi.stubGlobal("localStorage", blocked);
    Object.defineProperty(window, "localStorage", { value: blocked, configurable: true });
    expect(readBonesPref()).toBe(false);
    expect(() => writeBonesPref(true)).not.toThrow();
  });
});
