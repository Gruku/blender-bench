// User intent: the splat and its poster must agree on where the subject is. The astra goldfish hero is an ORTHOGRAPHIC
// camera and its run has no camera.json: numbers below are that run's (scene.glb camera node + splat/views.json), and the
// hero camera derived from them must aim at the hero target and frame the trained bounds inside the frame.
import { describe, expect, it } from "vitest";
import { parseHeroCamera } from "./heroCamera";
import { cameraFromGltf, projectHeroCamera } from "./heroCameraDerive";
import { parseSplatFrame, projectToNdc, heroPivotDistance, zUpToYUp, type V3 } from "./splatView";

const GLTF = {
  nodes: [{ name: "Portrait | aquarium", camera: 0, translation: [-5.699999809265137, 8.039999961853027, 24.5], rotation: [-0.09598720073699951, -0.11351112276315689, -0.01101873442530632, 0.9888277053833008] }],
  cameras: [{ type: "orthographic", orthographic: { ymag: 5.244999885559082, xmag: 5.244999885559082, znear: 0.1, zfar: 1000 } }],
};
const VIEWS = { center: [0, 0, 3.073504686355591], radius: 5.712830340727604, hero_target: [-0.45134830474853516, -1.9400062561035156, 3.5003747940063477], bounds: [[-4.39, -1.94, -0.025], [4.39, 1.94, 6.172009468078613]] };

describe("astra goldfish: derived orthographic hero vs the splat frame", () => {
  const cam = parseHeroCamera(projectHeroCamera(cameraFromGltf(GLTF, 1)), { allowOrtho: true })!;
  const frame = parseSplatFrame(VIEWS);

  it("parses as an orthographic camera of half height 5.245 at the poster's aspect", () => {
    expect(cam.orthoHalfHeight).toBeCloseTo(5.245, 3);
    expect(cam.aspect).toBe(1);
  });
  it("looks straight at the hero target: it lands at the centre of the frame", () => {
    const p = projectToNdc(cam, frame.heroTarget!, 1)!;
    expect(Math.abs(p.x)).toBeLessThan(1e-4);
    expect(Math.abs(p.y)).toBeLessThan(1e-4);
  });
  it("frames the whole trained bounds inside the poster (nothing cropped, nothing tiny)", () => {
    const [lo, hi] = frame.bounds!;
    const xs: number[] = [];
    const ys: number[] = [];
    for (const x of [lo[0], hi[0]]) for (const y of [lo[1], hi[1]]) for (const z of [lo[2], hi[2]]) {
      const n = projectToNdc(cam, [x, y, z] as V3, 1)!;
      xs.push(n.x);
      ys.push(n.y);
    }
    expect(Math.max(...xs.map(Math.abs))).toBeLessThan(1);
    expect(Math.max(...ys.map(Math.abs))).toBeLessThan(1);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(1); // fills most of the width
  });
  it("pivots on the hero target distance and keeps a narrower viewport's full width visible", () => {
    expect(heroPivotDistance(cam, frame)).toBeCloseTo(23.6, 1);
    const narrow = projectToNdc(cam, zUpToYUp([4.39, 0, 3]), 0.5)!;
    const wide = projectToNdc(cam, zUpToYUp([4.39, 0, 3]), 1)!;
    expect(Math.abs(narrow.x)).toBeLessThanOrEqual(Math.abs(wide.x) + 1e-9); // same world width, more room per NDC
  });
  it("a perspective hero projects the same way through the same helper", () => {
    const persp = { ...cam, orthoHalfHeight: undefined, fovY: 40 };
    const p = projectToNdc(persp, frame.heroTarget!, 1)!;
    expect(Math.abs(p.x)).toBeLessThan(1e-4);
    expect(projectToNdc(persp, [0, 0, 100] as V3, 1)).toBeNull(); // behind the camera
  });
});
