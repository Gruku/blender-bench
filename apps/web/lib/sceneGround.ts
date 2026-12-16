import * as THREE from "three";

/**
 * Ground plane + shadow rig for the scene viewer, all pure three (no DOM/WebGL)
 * so it unit-tests in node. The component owns the renderer (shadowMap.enabled)
 * and the on/off state; this module builds the objects and frames the shadow
 * cameras to the model so shadows land where the geometry actually is.
 *
 * Shadow casters depend on the shading mode. SCENE LIGHTS casts only from the
 * GLB's own lights (frameLightShadow frames each to the model); PREVIEW casts
 * from the viewer's synthetic key when the GLB has no lights (setupKeyShadow).
 */

const GRID_CENTER = 0x55575c;
const GRID_LINE = 0x4a4c50;

/**
 * A Blender-viewport-style ground for the model's bounding box: a grid at the
 * model's base plus a ShadowMaterial catcher plane (invisible except where
 * shadows fall). Sized and centered to the model so it reads at any scale.
 * Returned hidden-agnostic — the caller sets `.visible`.
 */
export function buildGround(box: THREE.Box3): THREE.Group {
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const span = Math.max(size.x, size.z, size.y * 0.5) || 1;
  const extent = span * 6;
  const baseY = box.min.y;

  const group = new THREE.Group();
  group.name = "viewer-ground";

  const grid = new THREE.GridHelper(extent, 12, GRID_CENTER, GRID_LINE);
  grid.position.set(center.x, baseY, center.z);
  group.add(grid);

  // ShadowMaterial draws nothing but the shadows cast onto it, so the catcher
  // plane stays invisible where no shadow lands (no fake solid floor tint).
  const catcher = new THREE.Mesh(
    new THREE.PlaneGeometry(extent, extent),
    new THREE.ShadowMaterial({ opacity: 0.32 }),
  );
  catcher.rotation.x = -Math.PI / 2;
  catcher.position.set(center.x, baseY, center.z);
  catcher.receiveShadow = true;
  catcher.name = "viewer-ground-catcher";
  group.add(catcher);

  return group;
}

/** Mark every mesh under `root` as both a shadow caster and receiver (so the
 *  model self-shadows even with the ground off). Returns the mesh count. */
export function enableMeshShadows(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    n++;
  });
  return n;
}

/**
 * Frame a light's shadow map to the model bounding box: orthographic frustum
 * for directional lights, far plane for point/spot, plus a sane map size and
 * depth bias. No-op for lights that can't cast (hemisphere/ambient).
 */
export function frameLightShadow(light: THREE.Light, box: THREE.Box3): void {
  const shadow = (light as THREE.Light & { shadow?: THREE.LightShadow }).shadow;
  if (!shadow) return;
  const size = box.getSize(new THREE.Vector3());
  const radius = Math.max(size.x, size.y, size.z) * 0.62 || 1;

  shadow.mapSize.set(2048, 2048);
  shadow.bias = -0.0008;

  const cam = shadow.camera as THREE.OrthographicCamera & { far: number; near: number };
  if ((light as THREE.DirectionalLight).isDirectionalLight) {
    cam.left = -radius;
    cam.right = radius;
    cam.top = radius;
    cam.bottom = -radius;
    cam.near = 0.05;
    cam.far = radius * 8;
  } else {
    cam.near = radius * 0.05;
    cam.far = radius * 12;
  }
  cam.updateProjectionMatrix();
}

/**
 * Position the viewer's synthetic key light relative to the model and frame its
 * shadow camera, preserving the light's original direction (so PREVIEW shading
 * is unchanged — only shadow coverage improves). `target` must be added to the
 * scene graph by the caller so its world matrix updates.
 */
export function setupKeyShadow(
  key: THREE.DirectionalLight,
  target: THREE.Object3D,
  box: THREE.Box3,
): void {
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const dir = new THREE.Vector3(5, 10, 7).normalize();

  key.position.copy(center).addScaledVector(dir, maxDim * 2);
  target.position.copy(center);
  key.target = target;
  frameLightShadow(key, box);
}
