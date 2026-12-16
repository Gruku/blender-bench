import { describe, it, expect } from "vitest";
import { pickSceneCamera, type GltfLike, type GltfCameraNode } from "./sceneCamera";

/** Build a mock gltf whose scene.traverse visits the given nodes. */
function gltf(cameras: unknown[] | undefined, nodes: GltfCameraNode[]): GltfLike {
  return {
    cameras,
    scene: { traverse: (cb) => nodes.forEach((n) => cb(n)) },
  };
}

describe("pickSceneCamera", () => {
  it("returns the first camera node when the GLB declares cameras", () => {
    const cam: GltfCameraNode = { isCamera: true, fov: 39.6 };
    const found = pickSceneCamera(gltf([{}], [{ isCamera: false }, cam, { isCamera: true }]));
    expect(found).toBe(cam);
  });

  it("returns null when the GLB declares no cameras (all current runs)", () => {
    // Even if a stray node claims isCamera, no `cameras` array → treat as none.
    expect(pickSceneCamera(gltf(undefined, [{ isCamera: true }]))).toBeNull();
    expect(pickSceneCamera(gltf([], [{ isCamera: true }]))).toBeNull();
  });

  it("returns null when cameras are declared but none are in the scene graph", () => {
    expect(pickSceneCamera(gltf([{}], [{ isCamera: false }]))).toBeNull();
  });

  it("tolerates a missing scene", () => {
    expect(pickSceneCamera({ cameras: [{}] })).toBeNull();
  });
});
