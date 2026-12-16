// User intent: the scene loader's compile wait must never outlive the viewer (an uncaught
// TypeError after unmount shows the dev error overlay and breaks clip runs).
import { describe, expect, it } from "vitest";
import type * as THREE from "three";
import { compileAbortable } from "./progressiveGlb";

const mat = {} as THREE.Material;
function fakeRenderer(opts: { ready: () => boolean; torn?: () => boolean }) {
  return {
    compile: () => new Set([mat]),
    extensions: { has: () => true },
    properties: {
      get: () => {
        if (opts.torn?.()) throw new TypeError("disposed");
        return { currentProgram: { isReady: opts.ready } };
      },
    },
  } as unknown as THREE.WebGLRenderer;
}

describe("compileAbortable", () => {
  it("resolves when programs become ready", async () => {
    let n = 0;
    await compileAbortable(fakeRenderer({ ready: () => ++n > 2 }), {} as THREE.Scene, {} as THREE.Camera, new AbortController().signal);
    expect(n).toBeGreaterThan(2);
  });
  it("stops polling on abort and never touches a torn-down renderer afterwards", async () => {
    const ac = new AbortController();
    let touched = 0;
    let torn = false;
    const p = compileAbortable(
      fakeRenderer({ ready: () => (touched++, false), torn: () => torn }),
      {} as THREE.Scene,
      {} as THREE.Camera,
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    torn = true;
    await p; // resolves, no throw
    const after = touched;
    await new Promise((r) => setTimeout(r, 40));
    expect(touched).toBe(after);
  });
  it("treats a renderer torn down mid-poll as done instead of throwing", async () => {
    await expect(
      compileAbortable(fakeRenderer({ ready: () => false, torn: () => true }), {} as THREE.Scene, {} as THREE.Camera, new AbortController().signal),
    ).resolves.toBeUndefined();
  });
});
