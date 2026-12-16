/**
 * Pure helper (no three import) to find a scene camera in a loaded GLTF. Ground
 * truth for "has a camera" is `gltf.cameras`; the node itself is located by
 * traversing the active scene graph so its world transform is available. Current
 * exported GLBs have no cameras → returns null (viewer auto-frames instead).
 */

export type GltfCameraNode = {
  isCamera?: boolean;
  /** Perspective vertical FOV in degrees, when present. */
  fov?: number;
};

export type GltfLike = {
  cameras?: unknown[];
  scene?: { traverse?: (cb: (node: GltfCameraNode) => void) => void };
};

/** First camera node in the scene graph, or null when the GLB has no camera. */
export function pickSceneCamera(gltf: GltfLike): GltfCameraNode | null {
  if (!gltf.cameras || gltf.cameras.length === 0) return null;
  let found: GltfCameraNode | null = null;
  gltf.scene?.traverse?.((node) => {
    if (!found && node.isCamera) found = node;
  });
  return found;
}
