import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { GlbPlayback } from "./glbPlayback";

function scene() {
  const root = new THREE.Group();
  const a = new THREE.Object3D();
  a.name = "A";
  const b = new THREE.Object3D();
  b.name = "B";
  root.add(a, b);
  return { root, a, b };
}
const moveX = (name: string, duration: number, to: number) =>
  new THREE.AnimationClip(name + "Action", duration, [new THREE.VectorKeyframeTrack(name + ".position", [0, duration], [0, 0, 0, to, 0, 0])]);

describe("GlbPlayback", () => {
  it("has no clips, no plan and does nothing", () => {
    const { root } = scene();
    const pb = new GlbPlayback(root, []);
    expect(pb.hasClips).toBe(false);
    pb.play();
    expect(pb.playing).toBe(false);
    expect(pb.tick(1)).toBe(false);
  });

  it("starts paused at frame 0 with loop on, and holds the first-frame pose", () => {
    const { root, a } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 4, 8)]);
    expect(pb.playing).toBe(false);
    expect(pb.time).toBe(0);
    expect(pb.loop).toBe(true);
    expect(a.position.x).toBe(0);
    expect(pb.tick(1)).toBe(false);
    expect(a.position.x).toBe(0);
  });

  it("plays: tick moves the node, then pause freezes it", () => {
    const { root, a } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 4, 8)]);
    pb.play();
    pb.tick(1);
    expect(pb.time).toBeCloseTo(1);
    expect(a.position.x).toBeCloseTo(2);
    pb.pause();
    pb.tick(1);
    expect(a.position.x).toBeCloseTo(2);
  });

  it("scrubs while paused", () => {
    const { root, a } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 4, 8)]);
    pb.seek(3);
    expect(a.position.x).toBeCloseTo(6);
    expect(pb.playing).toBe(false);
    pb.seek(99);
    expect(pb.time).toBe(4);
  });

  it("loops, or stops on the last frame and replays on PLAY", () => {
    const { root, a } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 4, 8)]);
    pb.play();
    pb.tick(0.1);
    pb.seek(3.9);
    pb.tick(0.2);
    expect(pb.time).toBeCloseTo(0.1);
    expect(pb.playing).toBe(true);
    pb.setLoop(false);
    pb.seek(3.9);
    pb.tick(0.2);
    expect(pb.time).toBe(4);
    expect(pb.playing).toBe(false);
    expect(a.position.x).toBeCloseTo(8);
    pb.play();
    expect(pb.time).toBe(0);
    expect(pb.playing).toBe(true);
  });

  it("disjoint clips default to ALL; a shorter one holds its last frame", () => {
    const { root, a, b } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 2, 4), moveX("B", 4, 8)]);
    expect(pb.selected?.id).toBe("all");
    expect(pb.duration).toBe(4);
    pb.seek(3);
    expect(a.position.x).toBeCloseTo(4);
    expect(b.position.x).toBeCloseTo(6);
  });

  it("switching to one clip rests the nodes the others drove", () => {
    const { root, a, b } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 2, 4), moveX("B", 4, 8)]);
    pb.seek(2);
    expect(a.position.x).toBeCloseTo(4);
    pb.select("clip:1");
    expect(pb.time).toBe(0);
    expect(a.position.x).toBe(0);
    pb.seek(2);
    expect(b.position.x).toBeCloseTo(4);
    expect(a.position.x).toBe(0);
  });

  it("carries state into a rebuilt playback for the full scene, dropping an unknown clip id", () => {
    const first = scene();
    const pb1 = new GlbPlayback(first.root, [moveX("A", 4, 8)]);
    pb1.play();
    pb1.seek(2);
    const second = scene();
    const pb2 = new GlbPlayback(second.root, [moveX("A", 4, 8)], pb1.state);
    expect(pb2.time).toBe(2);
    expect(pb2.playing).toBe(true);
    expect(second.a.position.x).toBeCloseTo(4);
    const pb3 = new GlbPlayback(scene().root, [moveX("A", 4, 8)], { chosen: "name:nope", time: 99 });
    expect(pb3.selected?.id).toBe("clip:0");
    expect(pb3.time).toBe(4);
  });

  it("proxy -> full: an unchosen clip follows the full scene's own default, not the proxy's index", () => {
    // proxy has one clip; the full scene has three on disjoint nodes, whose default is ALL
    const proxy = new GlbPlayback(scene().root, [moveX("A", 2, 4)]);
    proxy.play();
    proxy.seek(1);
    const full = scene();
    const pb = new GlbPlayback(full.root, [moveX("A", 2, 4), moveX("B", 4, 8)]);
    pb.restore(proxy.state);
    expect(pb.selected?.id).toBe("all");
    expect(pb.time).toBe(1);
    expect(pb.playing).toBe(true);
    pb.seek(4);
    expect(full.b.position.x).toBeCloseTo(8); // B plays too, not just clip 0
  });

  it("proxy -> full: a clip the person picked is matched by name even when the order differs", () => {
    const proxy = new GlbPlayback(scene().root, [moveX("A", 2, 4), moveX("B", 4, 8)]);
    proxy.select("clip:1"); // B
    const pb = new GlbPlayback(scene().root, [moveX("C", 1, 1), moveX("B", 4, 8), moveX("A", 2, 4)]);
    pb.restore(proxy.state);
    expect(pb.selected?.title).toBe("BAction");
    // ALL stays ALL, and a pick the full scene lacks falls back to its default
    const proxyAll = new GlbPlayback(scene().root, [moveX("A", 2, 4), moveX("B", 4, 8)]);
    proxyAll.select("all");
    const pb2 = new GlbPlayback(scene().root, [moveX("A", 2, 4), moveX("B", 4, 8), moveX("C", 1, 1)]);
    pb2.restore(proxyAll.state);
    expect(pb2.selected?.id).toBe("all");
    const pb3 = new GlbPlayback(scene().root, [moveX("X", 2, 4), moveX("Y", 4, 8)]);
    pb3.restore(proxy.state);
    expect(pb3.selected?.id).toBe("all");
  });

  it("adopts a sibling's state clamped to its own length", () => {
    const { root, a } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 2, 4)]);
    pb.applyRemote({ playing: true, loop: true, time: 5 });
    expect(pb.time).toBeCloseTo(1);
    expect(pb.playing).toBe(true);
    pb.applyRemote({ playing: false, loop: false, time: 5 });
    expect(pb.time).toBe(2);
    expect(a.position.x).toBeCloseTo(4);
    expect(pb.loop).toBe(false);
  });

  it("notifies listeners on changes, throttled while ticking, and stops after dispose", () => {
    const { root } = scene();
    const pb = new GlbPlayback(root, [moveX("A", 4, 8)]);
    const fn = vi.fn();
    pb.subscribe(fn);
    pb.play();
    expect(fn).toHaveBeenCalledTimes(1);
    pb.tick(0.001); // under a 30 Hz step from the last notification
    expect(fn).toHaveBeenCalledTimes(1);
    pb.tick(0.05);
    expect(fn).toHaveBeenCalledTimes(2);
    pb.dispose();
    pb.seek(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("dispose restores skinned-mesh culling and rests the nodes", () => {
    const { root, a } = scene();
    const skinned = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    root.add(skinned);
    const pb = new GlbPlayback(root, [moveX("A", 4, 8)]);
    expect(skinned.frustumCulled).toBe(false);
    pb.seek(2);
    expect(a.position.x).toBeCloseTo(4);
    pb.dispose();
    expect(skinned.frustumCulled).toBe(true);
    expect(a.position.x).toBe(0);
  });
});
