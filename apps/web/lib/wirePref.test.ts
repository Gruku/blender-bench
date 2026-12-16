// User intent: guard that the remembered wireframe-overlay choice round-trips and survives blocked storage.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readWirePref, writeWirePref, WIRE_PREF_KEY } from "./wirePref";

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("wire preference", () => {
  it("defaults to off and round-trips", () => {
    expect(readWirePref()).toBe(false);
    writeWirePref(true);
    expect(window.localStorage.getItem(WIRE_PREF_KEY)).toBe("1");
    expect(readWirePref()).toBe(true);
    writeWirePref(false);
    expect(readWirePref()).toBe(false);
  });

  it("survives storage being blocked", () => {
    const blocked = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    };
    vi.stubGlobal("localStorage", blocked);
    Object.defineProperty(window, "localStorage", { value: blocked, configurable: true });
    expect(readWirePref()).toBe(false);
    expect(() => writeWirePref(true)).not.toThrow();
  });
});
