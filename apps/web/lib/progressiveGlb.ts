// User intent: load big scene GLBs without a blind spinner. One module owns decoder
// setup (meshopt/Draco/KTX2, self-hosted), fetch-with-progress and abort, and the
// prefetch hook the AUTO mode (scene-loading-005) calls to warm a scene.
import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { mark } from "./perfMarks";
import { sceneLoadPlan, type ScenePlanStep } from "./sceneLoadPlan";

// Versioned by three's revision so a three bump can never serve stale wasm (public/decoders/r185).
export const DRACO_PATH = `/decoders/r${THREE.REVISION}/draco/`;
export const BASIS_PATH = `/decoders/r${THREE.REVISION}/basis/`;

/** Fetch a URL fully, reporting 0..1 progress from Content-Length (null if unknown). */
export async function fetchWithProgress(
  url: string,
  signal: AbortSignal,
  onProgress?: (fraction: number | null) => void,
  priority?: "low" | "high" | "auto",
): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal, priority } as RequestInit);
  if (!res.ok) throw new Error(`GLB ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body) {
    const buf = await res.arrayBuffer();
    onProgress?.(1);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress?.(total ? Math.min(loaded / total, 1) : null);
  }
  const out = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  onProgress?.(1);
  return out.buffer;
}

export type SceneLoader = {
  parse(buf: ArrayBuffer): Promise<GLTF>;
  dispose(): void;
};

/** GLTFLoader wired for meshopt, Draco and KTX2 (WebP textures are built in). */
export function createSceneLoader(renderer: THREE.WebGLRenderer): SceneLoader {
  const draco = new DRACOLoader().setDecoderPath(DRACO_PATH);
  const ktx2 = new KTX2Loader().setTranscoderPath(BASIS_PATH).detectSupport(renderer);
  const loader = new GLTFLoader().setDRACOLoader(draco).setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder);
  return {
    parse: (buf) => loader.parseAsync(buf, ""),
    dispose: () => {
      draco.dispose();
      ktx2.dispose();
    },
  };
}

export type ProgressiveHandlers = {
  /** Fetch progress for the step currently downloading. */
  onProgress?: (step: ScenePlanStep, fraction: number | null) => void;
  /** A scene is ready: first the proxy, later the full scene. Never called after abort. */
  onScene: (gltf: GLTF, step: ScenePlanStep) => void | Promise<void>;
};

/**
 * Run the plan for `url`: proxy first, then full web GLB, falling back to raw.
 * Resolves true when a full-stage scene was delivered; false when only a proxy (or
 * nothing) could be shown. A failing step never rejects, it moves to the next one.
 * The full download starts once the proxy bytes arrive (they share one pipe).
 */
export async function loadProgressive(
  url: string,
  loader: SceneLoader,
  signal: AbortSignal,
  h: ProgressiveHandlers,
): Promise<boolean> {
  const plan = sceneLoadPlan(url);
  const proxyStep = plan.find((s) => s.stage === "proxy");
  const fullSteps = plan.filter((s) => s.stage === "full");

  const fetchStep = async (step: ScenePlanStep) => {
    mark(`sl:${step.stage}-req`);
    const buf = await fetchWithProgress(step.url, signal, (f) => h.onProgress?.(step, f));
    mark(`sl:${step.stage}-bytes`);
    return buf;
  };
  const parseStep = async (buf: ArrayBuffer, step: ScenePlanStep) => {
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    const g = await loader.parse(buf);
    mark(`sl:${step.stage}-parsed`);
    return g;
  };

  // The full download starts only once the proxy bytes are in: both share one pipe,
  // and a 1 MB proxy must not queue behind (or split bandwidth with) 100 MB. The
  // proxy parses/shows while the full scene downloads; the full parse waits for the
  // proxy to be on screen so the swap is one clean replacement.
  let proxyDone: Promise<void> = Promise.resolve();
  if (proxyStep) {
    const bytes = fetchStep(proxyStep).catch(() => null);
    proxyDone = bytes.then(async (buf) => {
      if (!buf || signal.aborted) return;
      try {
        const g = await parseStep(buf, proxyStep);
        if (!signal.aborted) await h.onScene(g, proxyStep);
      } catch {
        /* proxy is optional */
      }
    });
    await bytes;
  }
  for (const step of fullSteps) {
    try {
      const gltf = await parseStep(await fetchStep(step), step);
      await proxyDone;
      if (signal.aborted) return false;
      await h.onScene(gltf, step);
      return true;
    } catch (e) {
      if (signal.aborted) return false;
      // fall through to the next (raw) step
    }
  }
  await proxyDone;
  return false;
}

/**
 * Warm the browser's HTTP cache for a scene so a later viewer opens instantly.
 * Fetches the proxy and then the full companion at low priority, reading and
 * discarding the body chunk by chunk (never holding the file in memory) so the
 * response completes and is cached under its immutable URL. Returns an abort function.
 */
export function prefetchScene(url: string, kinds: readonly ("proxy" | "web")[] = ["proxy", "web"]): () => void {
  const ac = new AbortController();
  const plan = sceneLoadPlan(url);
  // Never the raw GLB: only the companions asked for (proxy, optionally the web variant).
  const steps = plan.filter((s) => (kinds as readonly string[]).includes(s.kind));
  (async () => {
    for (const step of steps) {
      try {
        const res = await fetch(step.url, { signal: ac.signal, priority: "low" } as RequestInit);
        if (!res.ok || !res.body) continue;
        const reader = res.body.getReader();
        while (!(await reader.read()).done) {
          /* discard */
        }
      } catch {
        if (ac.signal.aborted) return;
      }
    }
  })();
  return () => ac.abort();
}

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

type AnyMaterial = THREE.Material & Record<string, unknown>;
const materialsOf = (root: THREE.Object3D): AnyMaterial[] => {
  const out = new Set<AnyMaterial>();
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    for (const x of Array.isArray(m) ? m : m ? [m] : []) out.add(x as AnyMaterial);
  });
  return [...out];
};

/**
 * Proxy-only: make the placeholder cheap, not faithful. Every shader program is a
 * serial main-thread link on first render (3-9 s with 100+ clearcoat/transmission
 * materials), so the proxy uses one plain opaque FrontSide standard material per
 * source material (colour, map, roughness, metalness, emissive kept; alphaTest kept)
 * and casts no shadows (no shadow-depth programs). The shared lights are untouched,
 * so the old or full model never recompiles when the proxy comes and goes.
 */
export function lightenForProxy(root: THREE.Object3D): void {
  root.userData.slProxy = true; // viewer re-applies "no shadow casting" after enableMeshShadows
  const cache = new Map<THREE.Material, THREE.Material>();
  const plain = (m: THREE.Material): THREE.Material => {
    const hit = cache.get(m);
    if (hit) return hit;
    const p = m as THREE.MeshPhysicalMaterial;
    const s = new THREE.MeshStandardMaterial({
      name: p.name,
      color: p.color ?? new THREE.Color(0xcccccc),
      map: p.map ?? null,
      roughness: typeof p.roughness === "number" ? p.roughness : 0.8,
      metalness: typeof p.metalness === "number" ? p.metalness : 0,
      emissive: p.emissive ?? new THREE.Color(0),
      emissiveIntensity: p.emissiveIntensity ?? 1,
      alphaTest: p.alphaTest ?? 0,
      vertexColors: p.vertexColors ?? false,
      side: THREE.FrontSide,
      transparent: false,
    });
    m.dispose();
    cache.set(m, s);
    return s;
  };
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = false;
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(plain) : plain(mesh.material);
  });
}

/**
 * Get a model ready so showing it costs no long frame: compile its shader programs
 * in parallel (KHR_parallel_shader_compile, off the main thread) and upload its
 * textures a few ms per frame. Call it with the scene in EXACTLY the state it will
 * render in (new model added, old model hidden, lights/shadows/mode applied, render
 * loop paused): program keys include the light count, so any difference (for example
 * two models' lights at once) builds programs that the real render then rebuilds.
 * Known gap: shadow-depth programs and a few transparent two-sided material variants
 * are only created by the first real render and link serially (see the design doc).
 */
export async function prepareForDisplay(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  root: THREE.Object3D,
  signal: AbortSignal,
): Promise<void> {
  try {
    await compileAbortable(renderer, scene, camera, signal);
  } catch {
    /* compile is an optimisation; the first render will compile instead */
  }
  if (signal.aborted) return;
  const textures = new Set<THREE.Texture>();
  for (const m of materialsOf(root)) {
    for (const v of Object.values(m)) if (v && (v as THREE.Texture).isTexture) textures.add(v as THREE.Texture);
  }
  let t0 = performance.now();
  for (const t of textures) {
    if (signal.aborted) return;
    renderer.initTexture(t);
    if (performance.now() - t0 > 6) {
      await nextFrame();
      t0 = performance.now();
    }
  }
}

/**
 * renderer.compile + our own readiness poll. three's compileAsync polls from a
 * setTimeout that nothing can cancel; after the viewer unmounts (renderer disposed)
 * it throws an uncaught TypeError. This poll stops on abort and tolerates a
 * disposed renderer.
 */
export async function compileAbortable(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  signal: AbortSignal,
  timeoutMs = 30_000,
): Promise<void> {
  const pending = new Set(renderer.compile(scene, camera) as Set<THREE.Material>);
  if (!renderer.extensions.has("KHR_parallel_shader_compile")) return; // links happen on first use
  const t0 = Date.now();
  while (pending.size && !signal.aborted && Date.now() - t0 < timeoutMs) {
    for (const m of [...pending]) {
      let ready = true;
      try {
        const program = (renderer.properties.get(m) as { currentProgram?: { isReady(): boolean } }).currentProgram;
        ready = !program || program.isReady();
      } catch {
        ready = true; // renderer torn down: stop waiting
      }
      if (ready) pending.delete(m);
    }
    if (pending.size) await new Promise((r) => setTimeout(r, 10));
  }
}
