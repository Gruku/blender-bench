import { describe, it, expect, vi } from "vitest";
import {
  ViewerSync,
  cameraFromPose,
  isLocalChange,
  poseFromCamera,
  reconcileSettings,
  settingsEqual,
  type Framing,
  type OrbitPose,
  type ViewerSettings,
} from "./viewerSync";

const BASE: ViewerSettings = {
  mode: "scene",
  source: "baked",
  ground: false,
  gizmos: false,
  auto: true,
  wire: false,
};

const POSE: OrbitPose = {
  azimuth: 1.2,
  polar: 0.9,
  radiusRatio: 1.4,
  targetOffset: { x: 0, y: 0, z: 0 },
};

function member() {
  return { onSettings: vi.fn(), onPose: vi.fn() };
}

describe("ViewerSync defaults", () => {
  it("mirrors settings by default and does not mirror camera by default", () => {
    const bus = new ViewerSync();
    expect(bus.settingsEnabled).toBe(true);
    expect(bus.cameraEnabled).toBe(false);
  });
});

describe("settings sync", () => {
  it("fans a change out to other viewers but never echoes to the sender", () => {
    const bus = new ViewerSync();
    const a = member();
    const b = member();
    bus.join("a", a);
    bus.join("b", b);

    bus.publishSettings("a", { ...BASE, mode: "wire" });

    expect(b.onSettings).toHaveBeenCalledWith({ ...BASE, mode: "wire" });
    expect(a.onSettings).not.toHaveBeenCalled();
  });

  it("reaches every member, not just a pair (sandbox holds up to four)", () => {
    const bus = new ViewerSync();
    const all = ["a", "b", "c", "d"].map((id) => {
      const m = member();
      bus.join(id, m);
      return m;
    });

    bus.publishSettings("a", { ...BASE, ground: true });

    expect(all[0].onSettings).not.toHaveBeenCalled();
    for (const m of all.slice(1)) {
      expect(m.onSettings).toHaveBeenCalledWith({ ...BASE, ground: true });
    }
  });

  it("stops fanning out once switched off, leaving panes independent", () => {
    const bus = new ViewerSync();
    const b = member();
    bus.join("a", member());
    bus.join("b", b);

    bus.setSettingsEnabled(false);
    bus.publishSettings("a", { ...BASE, mode: "wire" });

    expect(b.onSettings).not.toHaveBeenCalled();
  });

  it("re-converges the group when switched back on after divergence", () => {
    const bus = new ViewerSync();
    const a = member();
    const b = member();
    bus.join("a", a);
    bus.join("b", b);

    bus.setSettingsEnabled(false);
    bus.publishSettings("a", { ...BASE, mode: "wire" }); // recorded, not fanned out
    expect(b.onSettings).not.toHaveBeenCalled();

    bus.setSettingsEnabled(true);

    // Everyone, sender included, adopts the last known settings so the panes match.
    expect(b.onSettings).toHaveBeenCalledWith({ ...BASE, mode: "wire" });
    expect(a.onSettings).toHaveBeenCalledWith({ ...BASE, mode: "wire" });
  });

  it("offers current settings to a late joiner only while sync is on", () => {
    const bus = new ViewerSync();
    bus.join("a", member());
    bus.publishSettings("a", { ...BASE, mode: "solid" });
    expect(bus.currentSettings()).toEqual({ ...BASE, mode: "solid" });

    bus.setSettingsEnabled(false);
    expect(bus.currentSettings()).toBeNull();
  });

  it("drops a viewer on leave so it stops receiving", () => {
    const bus = new ViewerSync();
    const b = member();
    bus.join("a", member());
    const leave = bus.join("b", b);

    leave();
    bus.publishSettings("a", { ...BASE, mode: "wire" });

    expect(b.onPose).not.toHaveBeenCalled();
    expect(b.onSettings).not.toHaveBeenCalled();
    expect(bus.size).toBe(1);
  });
});

describe("camera sync", () => {
  it("does not mirror pose until explicitly enabled", () => {
    const bus = new ViewerSync();
    const b = member();
    bus.join("a", member());
    bus.join("b", b);

    bus.publishPose("a", POSE);
    expect(b.onPose).not.toHaveBeenCalled();

    bus.setCameraEnabled(true);
    bus.publishPose("a", POSE);
    expect(b.onPose).toHaveBeenCalledWith(POSE);
  });

  it("never echoes a pose back to the mover, so there is no A->B->A loop", () => {
    const bus = new ViewerSync();
    const a = member();
    bus.join("a", a);
    bus.join("b", member());
    bus.setCameraEnabled(true);

    bus.publishPose("a", POSE);

    expect(a.onPose).not.toHaveBeenCalled();
  });

  it("keeps settings and camera sync independent of each other", () => {
    const bus = new ViewerSync();
    const b = member();
    bus.join("a", member());
    bus.join("b", b);

    // The user's default: settings mirror, movement does not.
    bus.publishSettings("a", { ...BASE, mode: "wire" });
    bus.publishPose("a", POSE);

    expect(b.onSettings).toHaveBeenCalledTimes(1);
    expect(b.onPose).not.toHaveBeenCalled();
  });
});

describe("live-view registry", () => {
  const snap = { pose: POSE, settings: BASE };

  it("reads back what a registered pane is showing right now", () => {
    const bus = new ViewerSync();
    bus.registerView("gpt-5.6-terra", () => snap);
    expect(bus.readView("gpt-5.6-terra")).toEqual(snap);
  });

  it("reads on demand, so it sees the CURRENT camera and not the one at register time", () => {
    const bus = new ViewerSync();
    let live = { pose: POSE, settings: BASE };
    bus.registerView("a", () => live);
    const moved = { pose: { ...POSE, azimuth: 3 }, settings: BASE };
    live = moved;
    expect(bus.readView("a")).toEqual(moved);
  });

  it("returns null for a pane that was never registered or has gone", () => {
    const bus = new ViewerSync();
    expect(bus.readView("nobody")).toBeNull();
    const leave = bus.registerView("a", () => snap);
    leave();
    expect(bus.readView("a")).toBeNull();
  });

  it("returns null while a pane's GLB has not loaded (no framing yet)", () => {
    const bus = new ViewerSync();
    bus.registerView("a", () => ({ pose: null, settings: BASE }));
    expect(bus.readView("a")?.pose).toBeNull();
  });

  // A remount registers the replacement BEFORE the old instance's cleanup runs;
  // a naive delete-on-leave would then unregister the live pane.
  it("does not let a departing pane unregister its replacement", () => {
    const bus = new ViewerSync();
    const leaveOld = bus.registerView("a", () => snap);
    const fresh = { pose: { ...POSE, azimuth: 9 }, settings: BASE };
    bus.registerView("a", () => fresh);
    leaveOld();
    expect(bus.readView("a")).toEqual(fresh);
  });

  it("is independent of sync membership and of the sync toggles", () => {
    const bus = new ViewerSync();
    bus.registerView("a", () => snap);
    bus.setSettingsEnabled(false);
    bus.setCameraEnabled(false);
    // The exporter must still be able to read the view with sync switched off.
    expect(bus.readView("a")).toEqual(snap);
    expect(bus.size).toBe(0); // never joined the fan-out
  });
});

describe("reconcileSettings", () => {
  const local: ViewerSettings = { ...BASE, source: "raw", gizmos: false };

  it("keeps local source when this run has no baked GLB to switch to", () => {
    const out = reconcileSettings({ ...BASE, source: "baked" }, local, {
      hasPreview: false,
      hasLights: true,
    });
    expect(out.source).toBe("raw");
  });

  it("adopts source when this run does have a baked GLB", () => {
    const out = reconcileSettings({ ...BASE, source: "baked" }, local, {
      hasPreview: true,
      hasLights: true,
    });
    expect(out.source).toBe("baked");
  });

  it("keeps gizmos off when this run's GLB exported no lights", () => {
    const out = reconcileSettings({ ...BASE, gizmos: true }, local, {
      hasPreview: true,
      hasLights: false,
    });
    expect(out.gizmos).toBe(false);
  });

  it("mirrors shading, ground and auto regardless of capabilities", () => {
    const out = reconcileSettings(
      { mode: "wire", source: "baked", ground: true, gizmos: true, auto: false, wire: true },
      local,
      { hasPreview: false, hasLights: false },
    );
    expect(out.mode).toBe("wire");
    expect(out.ground).toBe(true);
    expect(out.auto).toBe(false);
  });
});

describe("isLocalChange", () => {
  it("treats a first-ever change as local (nothing adopted yet)", () => {
    expect(isLocalChange(BASE, null)).toBe(true);
  });

  it("suppresses a state that is exactly what we adopted from a sibling", () => {
    expect(isLocalChange(BASE, { ...BASE })).toBe(false);
  });

  it("publishes when the user moves off the adopted state", () => {
    expect(isLocalChange({ ...BASE, mode: "wire" }, BASE)).toBe(true);
  });

  // The bug this replaced a boolean flag to fix: an adoption that never reaches
  // the DOM (another effect re-asserts the old value in the same flush) left a
  // boolean stranded true, and the pane silently stopped publishing forever. A
  // stamp that does not match the live state must suppress NOTHING.
  it("suppresses nothing when an adoption never took effect", () => {
    const adoptedButOverwritten: ViewerSettings = { ...BASE, source: "raw" };
    const live: ViewerSettings = { ...BASE, source: "baked" }; // adoption netted out
    expect(isLocalChange(live, adoptedButOverwritten)).toBe(true);
    // ...and the user's next real change still publishes.
    expect(isLocalChange({ ...live, ground: true }, adoptedButOverwritten)).toBe(true);
  });

  it("does not swallow a sibling's own local change that differs from ours", () => {
    // Same-flush case: a sibling stamped us with ITS settings, but our state is
    // genuinely different, so ours is a real local change and must go out.
    const stampedBySibling: ViewerSettings = { ...BASE, mode: "wire" };
    const ourOwnChange: ViewerSettings = { ...BASE, ground: true };
    expect(isLocalChange(ourOwnChange, stampedBySibling)).toBe(true);
  });
});

/**
 * A faithful model of SceneViewer's publish effect, so the mount/adopt/StrictMode
 * ORDERING can be tested without WebGL. Mirrors the real body exactly; if that
 * body changes, change this with it.
 */
function makePublishEffect(publish: (s: ViewerSettings) => void) {
  let known: ViewerSettings | null = null;
  let adopted: ViewerSettings | null = null;
  return {
    /** applySettings() adopting a sibling's state: stamp, then queue setters. */
    adopt: (s: ViewerSettings) => {
      adopted = s;
    },
    /** One run of the publish effect against the currently rendered state. */
    run: (current: ViewerSettings) => {
      const wasAdopted = adopted;
      adopted = null;
      const wasKnown = known;
      known = current;
      if (wasKnown === null) return;
      if (settingsEqual(wasKnown, current)) return;
      if (!isLocalChange(current, wasAdopted)) return;
      publish(current);
    },
  };
}

describe("publish effect ordering", () => {
  const GROUP: ViewerSettings = { ...BASE, mode: "wire" };

  it("does not publish on a plain mount", () => {
    const publish = vi.fn();
    const fx = makePublishEffect(publish);
    fx.run(BASE);
    expect(publish).not.toHaveBeenCalled();
  });

  // The regression: StrictMode runs a mount's effects twice. A separate
  // "published once" flag was spent by the first pass, so the second pass fanned
  // this pane's pre-adoption DEFAULTS over an established group -- re-picking a
  // compare slot reset every other pane.
  it("does not stomp an established group across StrictMode's double mount", () => {
    const publish = vi.fn();
    const fx = makePublishEffect(publish);

    fx.run(BASE); // publish effect, setup #1
    fx.adopt(GROUP); // join effect, setup #1 -- setters queued, no render yet
    fx.run(BASE); // publish effect, setup #2 -- still pre-adoption state

    expect(publish).not.toHaveBeenCalled();
  });

  it("does not re-publish a state adopted from a sibling", () => {
    const publish = vi.fn();
    const fx = makePublishEffect(publish);
    fx.run(BASE);
    fx.adopt(GROUP);
    fx.run(GROUP); // the adoption rendered
    expect(publish).not.toHaveBeenCalled();
  });

  it("publishes a real user change after mounting into a group", () => {
    const publish = vi.fn();
    const fx = makePublishEffect(publish);
    fx.run(BASE);
    fx.adopt(GROUP);
    fx.run(GROUP);

    const userChange = { ...GROUP, ground: true };
    fx.run(userChange);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(userChange);
  });

  // The original Critical: an adoption that never reaches the DOM must not leave
  // the pane mute. Here the adoption is netted out, so state never changes.
  it("still publishes the next user change when an adoption never lands", () => {
    const publish = vi.fn();
    const fx = makePublishEffect(publish);
    fx.run(BASE);
    fx.adopt(GROUP); // netted out by another writer -- no render, no effect run

    const userChange = { ...BASE, ground: true };
    fx.run(userChange);

    expect(publish).toHaveBeenCalledWith(userChange);
  });

  it("publishes a user toggle back to a previously-adopted value", () => {
    const publish = vi.fn();
    const fx = makePublishEffect(publish);
    fx.run(BASE);
    fx.adopt(GROUP);
    fx.run(GROUP); // adopted wire
    fx.run({ ...GROUP, mode: "solid" }); // user picks solid
    publish.mockClear();
    fx.run(GROUP); // user picks wire again -- their own choice, must go out

    expect(publish).toHaveBeenCalledWith(GROUP);
  });
});

describe("pose round-trip", () => {
  const framing: Framing = { center: { x: 0, y: 0, z: 0 }, dist: 10 };

  it("returns to the same camera through the same framing", () => {
    const cameraPos = { x: 7, y: 5, z: -3 };
    const target = { x: 1, y: 0.5, z: 0 };
    const pose = poseFromCamera(cameraPos, target, framing)!;
    const back = cameraFromPose(pose, framing);

    expect(back.position.x).toBeCloseTo(cameraPos.x, 6);
    expect(back.position.y).toBeCloseTo(cameraPos.y, 6);
    expect(back.position.z).toBeCloseTo(cameraPos.z, 6);
    expect(back.target.x).toBeCloseTo(target.x, 6);
    expect(back.target.y).toBeCloseTo(target.y, 6);
    expect(back.target.z).toBeCloseTo(target.z, 6);
  });

  it("carries angles verbatim but rescales distance to the receiving model", () => {
    // The whole point: pane B's model is 100x bigger and sits far from the origin.
    // The mirrored camera must land at B's OWN framing distance, not A's world units.
    const small: Framing = { center: { x: 0, y: 0, z: 0 }, dist: 2 };
    const big: Framing = { center: { x: 500, y: 0, z: -200 }, dist: 200 };

    const pose = poseFromCamera({ x: 0, y: 0, z: 4 }, { x: 0, y: 0, z: 0 }, small)!;
    expect(pose.radiusRatio).toBeCloseTo(2, 6); // twice its own framing distance

    const applied = cameraFromPose(pose, big);
    // Same "twice the framing distance" relationship, in B's units and around B.
    const r = Math.hypot(
      applied.position.x - applied.target.x,
      applied.position.y - applied.target.y,
      applied.position.z - applied.target.z,
    );
    expect(r).toBeCloseTo(400, 4);
    expect(applied.target.x).toBeCloseTo(big.center.x, 6);
    expect(applied.target.z).toBeCloseTo(big.center.z, 6);
  });

  it("mirrors a pan as an offset in the receiver's own scale", () => {
    const a: Framing = { center: { x: 0, y: 0, z: 0 }, dist: 10 };
    const b: Framing = { center: { x: 100, y: 0, z: 0 }, dist: 20 };
    // Panned one framing-distance along +X in A.
    const pose = poseFromCamera({ x: 10, y: 10, z: 10 }, { x: 10, y: 0, z: 0 }, a)!;
    expect(pose.targetOffset.x).toBeCloseTo(1, 6);

    const applied = cameraFromPose(pose, b);
    expect(applied.target.x).toBeCloseTo(120, 6); // b.center.x + 1 * b.dist
  });

  it("refuses to build a pose from a degenerate framing or a zero radius", () => {
    expect(poseFromCamera({ x: 1, y: 1, z: 1 }, { x: 0, y: 0, z: 0 }, { center: { x: 0, y: 0, z: 0 }, dist: 0 })).toBeNull();
    expect(poseFromCamera({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, framing)).toBeNull();
  });
});

describe("settingsEqual", () => {
  it("is true for identical settings and false on any single difference", () => {
    expect(settingsEqual(BASE, { ...BASE })).toBe(true);
    expect(settingsEqual(BASE, { ...BASE, mode: "wire" })).toBe(false);
    expect(settingsEqual(BASE, { ...BASE, ground: true })).toBe(false);
    expect(settingsEqual(BASE, { ...BASE, auto: false })).toBe(false);
    expect(settingsEqual(BASE, { ...BASE, wire: true })).toBe(false);
  });
});

describe("playback sync", () => {
  it("fans play/pause/scrub to the other panes only, and follows the settings toggle", () => {
    const bus = new ViewerSync();
    const a = { ...member(), onPlayback: vi.fn() };
    const b = { ...member(), onPlayback: vi.fn() };
    bus.join("a", a);
    bus.join("b", b);
    bus.publishPlayback("a", { playing: true, loop: true, time: 1.5 });
    expect(a.onPlayback).not.toHaveBeenCalled();
    expect(b.onPlayback).toHaveBeenCalledWith({ playing: true, loop: true, time: 1.5 });
    bus.setSettingsEnabled(false);
    bus.publishPlayback("a", { playing: false, loop: true, time: 2 });
    expect(b.onPlayback).toHaveBeenCalledTimes(1);
  });

  it("skips panes that have no animation controls and does not replay to a late joiner", () => {
    const bus = new ViewerSync();
    const plain = member(); // no onPlayback
    const late = { ...member(), onPlayback: vi.fn() };
    bus.join("a", plain);
    bus.publishPlayback("x", { playing: true, loop: true, time: 0 });
    bus.join("b", late);
    expect(late.onPlayback).not.toHaveBeenCalled(); // a new pane stays paused at frame 0
  });
});
