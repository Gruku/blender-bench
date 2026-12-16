"use client";
// User intent: dev-only inspector for one splat run: the scene with its training cameras coloured by component (like the
// camera-planner artifact), per-component counts and pitch stats, plan stats, and splat_bench probe scores + contact sheet.
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import styles from "./SplatRelease.module.css";
import SplatFidelity from "./SplatFidelity";
import SplatShare from "./SplatShare";
import type { BenchVariant, InspectorData, SuiteReport } from "@/lib/splatInspect";

const PALETTE = ["#c0392b", "#2874a6", "#1e8449", "#b9770e", "#7d3c98", "#117a8b", "#7b7d7d", "#a04000", "#2c3e50"];
const colorOf = (names: string[], c: string) => PALETTE[Math.max(0, names.indexOf(c)) % PALETTE.length];

const f1 = (n: number | null | undefined, d = 1) => (n == null ? "-" : n.toFixed(d));
const pct = (n: number | null | undefined) => (n == null ? "-" : `${(n * 100).toFixed(1)}%`);

function CameraView({ data, hidden }: { data: InspectorData; hidden: Set<string> }) {
  const host = useRef<HTMLDivElement>(null);
  const cameraGroup = useRef<THREE.Group | null>(null);
  const names = useMemo(() => data.components.map((c) => c.component), [data]);
  const [sceneNote, setSceneNote] = useState("loading scene");

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0xe4dcc2);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x888877, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(3, 5, 2);
    scene.add(sun);
    const cam = new THREE.PerspectiveCamera(50, 1, 0.05, 20000);
    const c = data.frame.center ?? [0, 0, 0];
    const r = data.frame.radius ?? 5;
    cam.position.set(c[0] + r * 1.6, c[1] + r * 1.2, c[2] + r * 1.6);
    const controls = new OrbitControls(cam, renderer.domElement);
    controls.target.set(c[0], c[1], c[2]);
    controls.update();
    const group = new THREE.Group();
    scene.add(group);
    cameraGroup.current = group;

    const size = Math.max(r * 0.06, 0.05);
    for (const v of data.cameras) {
      const col = new THREE.Color(colorOf(names, v.component));
      const pos = new THREE.Vector3(...v.pos);
      const fwd = new THREE.Vector3(...v.fwd);
      const side = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0));
      if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
      side.normalize();
      const up = new THREE.Vector3().crossVectors(side, fwd).normalize();
      const half = Math.tan((v.hfov_deg * Math.PI) / 360) * size;
      const base = pos.clone().addScaledVector(fwd, size);
      const k = [
        base.clone().addScaledVector(side, -half).addScaledVector(up, -half),
        base.clone().addScaledVector(side, half).addScaledVector(up, -half),
        base.clone().addScaledVector(side, half).addScaledVector(up, half),
        base.clone().addScaledVector(side, -half).addScaledVector(up, half),
      ];
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i < 4; i++) pts.push(pos, k[i], k[i], k[(i + 1) % 4]);
      const line = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: col }));
      line.userData.component = v.component;
      group.add(line);
    }

    let disposed = false;
    const loader = new GLTFLoader();
    const run = encodeURIComponent(data.run);
    const tryLoad = async (query: string) => {
      const g = await loader.loadAsync(`/api/scene/${run}${query}`);
      return g.scene;
    };
    (async () => {
      for (const [q, label] of [["?variant=proxy", "proxy GLB"], ["?variant=web", "web GLB"], ["", "raw GLB"]] as const) {
        try {
          const s = await tryLoad(q);
          if (disposed) return;
          s.traverse((o) => {
            const m = o as THREE.Mesh;
            if (m.isMesh) m.material = new THREE.MeshStandardMaterial({ color: 0x9a947f, roughness: 0.9, transparent: true, opacity: 0.55 });
          });
          scene.add(s);
          setSceneNote(label);
          return;
        } catch {
          /* next variant */
        }
      }
      if (!disposed) setSceneNote("no scene GLB");
    })();

    const resize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      renderer.setSize(w, h);
      cam.aspect = w / Math.max(h, 1);
      cam.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      controls.update();
      renderer.render(scene, cam);
    };
    loop();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      el.removeChild(renderer.domElement);
      cameraGroup.current = null;
    };
  }, [data, names]);

  useEffect(() => {
    cameraGroup.current?.children.forEach((o) => {
      o.visible = !hidden.has(o.userData.component);
    });
  }, [hidden, data]);

  return (
    <div>
      <div ref={host} style={{ height: 520, border: "1px solid #8f8875", background: "#e4dcc2" }} />
      <small className={styles.muted}>scene: {sceneNote}. Drag to orbit, wheel to zoom.</small>
    </div>
  );
}

const NO_HIDDEN: Set<string> = new Set();

function VariantCameras({ data, v }: { data: InspectorData; v: BenchVariant }) {
  const derived = useMemo<InspectorData>(
    () => ({ ...data, cameras: v.cameras, components: v.camera_components, total: v.cameras.length, frame: v.frame ?? data.frame }),
    [data, v],
  );
  if (!v.cameras.length) return <span className={styles.muted}>No splat_bench/{v.variant}/views.json for this variant.</span>;
  return <CameraView data={derived} hidden={NO_HIDDEN} />;
}

function SuitePanel({ suites }: { suites: SuiteReport[] }) {
  return (
    <div className={styles.body}>
      {suites.map((s) => (
        <div key={s.suite}>
          <small className={styles.muted}>suite {s.suite}: {s.n_runs} runs{s.generated_at ? " · " + s.generated_at : ""}. Means over the runs each variant finished.</small>
          <div className={styles.tableWrap}>
            <table>
              <thead>
                <tr><th>VARIANT</th><th>RUNS</th><th>V PSNR</th><th>vs BASE</th><th>SSIM</th><th>WORST DECILE</th><th>FLOATER MASS</th><th>OUTSIDE REACH</th><th>ANCHORED</th><th>GPU MIN</th></tr>
              </thead>
              <tbody>
                {s.variants.map((x) => (
                  <tr key={x.variant}>
                    <td>{x.variant}{x.scores_model === "unpruned" ? " (scores: unpruned model)" : ""}</td>
                    <td>{x.runs_done ?? "-"}/{x.runs_total ?? "-"}</td>
                    <td>{f1(x.v_weighted_psnr, 2)}</td>
                    <td title={x.quality_delta ?? undefined}>{x.quality_delta ? "not measured" : f1(x.delta_psnr, 2)}</td>
                    <td>{f1(x.v_weighted_ssim, 3)}</td><td>{f1(x.worst_decile_psnr, 2)}</td>
                    <td>{pct(x.floater_mass)}</td><td>{pct(x.outside_reach_frac)}</td><td>{pct(x.hero_anchored_frac)}</td><td>{f1(x.gpu_minutes, 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </div>
  );
}

function BenchPanel({ data, variants }: { data: InspectorData; variants: BenchVariant[] }) {
  const run = data.run;
  const [sel, setSel] = useState(variants[0]?.variant ?? "");
  const v = variants.find((x) => x.variant === sel) ?? variants[0];
  if (!v) return <span className={styles.muted}>No splat_bench results for this run.</span>;
  return (
    <div className={styles.body}>
      <div className={styles.controlRow}>
        <span className={styles.controlLabel}>VARIANT</span>
        {variants.map((x) => (
          <button key={x.variant} className={`${styles.btn} ${x.variant === v.variant ? styles.btnOn : ""}`} aria-pressed={x.variant === v.variant} onClick={() => setSel(x.variant)}>
            {x.variant}
          </button>
        ))}
      </div>
      {v.scores_model === "unpruned" ? (
        <div className={styles.muted} role="note">
          Prune is on: these quality scores are of the UNPRUNED model (Brush cannot render the pruned PLY), so they say nothing about prune harm.
          Floater mass is measured on the raw model; pruned {v.pruned?.count ?? "-"} splats = {pct(v.pruned?.mass_frac ?? null)} of opacity mass.
        </div>
      ) : null}
      <div className={styles.tiles}>
        <div className={styles.tile}><b>{f1(v.v_weighted_psnr, 2)}</b><small>V-weighted PSNR (dB)</small></div>
        <div className={styles.tile}><b>{f1(v.worst_decile_psnr, 2)}</b><small>worst decile PSNR (dB)</small></div>
        <div className={styles.tile}><b>{f1(v.gap_db, 2)}</b><small>gap vs production heldout (dB)</small></div>
        <div className={styles.tile}><b>{pct(v.floater_mass_frac)}</b><small>floater mass</small></div>
        <div className={styles.tile}><b>{v.n_train ?? "-"} / {v.n_probe ?? "-"}</b><small>train / probe views{v.planner ? ` · ${v.planner}` : ""}</small></div>
      </div>
      <div className={styles.tableWrap}>
        <table>
          <thead>
            <tr><th>COMPONENT</th><th>N</th><th>PSNR</th><th>PSNR MASKED</th><th>SSIM</th><th>PSNR MIN</th></tr>
          </thead>
          <tbody>
            {v.components.map((c) => (
              <tr key={c.component}>
                <td>{c.component}</td><td>{c.n ?? "-"}</td><td>{f1(c.psnr, 2)}</td><td>{f1(c.psnr_masked, 2)}</td><td>{f1(c.ssim, 3)}</td><td>{f1(c.psnr_min, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <VariantCameras data={data} v={v} />
      {v.has_contact ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={`/api/dev/splat-inspect/${encodeURIComponent(run)}?contact=${encodeURIComponent(v.variant)}`} alt={`contact sheet ${v.variant}`} style={{ maxWidth: "100%", border: "1px solid #8f8875" }} />
      ) : (
        <span className={styles.muted}>No contact sheet for this variant.</span>
      )}
    </div>
  );
}

export default function SplatInspector({ run }: { run: string }) {
  const [data, setData] = useState<InspectorData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [tab, setTab] = useState<"cameras" | "bench" | "suite">("cameras");

  useEffect(() => {
    fetch(`/api/dev/splat-inspect/${encodeURIComponent(run)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: InspectorData) => setData(d))
      .catch((e) => setError(e instanceof Error ? e.message : "load failed"));
  }, [run]);

  if (!data) return <div className={styles.root}>{error ? `Could not load ${run}: ${error}` : "Loading…"}</div>;
  const names = data.components.map((c) => c.component);
  const toggle = (c: string) =>
    setHidden((h) => {
      const n = new Set(h);
      if (n.has(c)) n.delete(c);
      else n.add(c);
      return n;
    });

  return (
    <div className={styles.root}>
      <div className={styles.bar}>
        <b>SPLAT INSPECTOR</b>
        <small>{data.run}</small>
        <span className={styles.spacer} />
        <a className={styles.btn} href="/dev/splats">BACK TO RELEASE</a>
        <a className={styles.btn} href={`/dev/splats/${encodeURIComponent(data.run)}/compare`}>COMPARE SPLATS</a>
        <SplatFidelity run={data.run} anchorRunnerId={null} buttonClassName={styles.btn} />
        <SplatShare run={data.run} buttonClassName={styles.btn} />
        <a className={styles.btn} href={`/runs/${encodeURIComponent(data.run)}?view=splat`} target="_blank" rel="noreferrer">RUN PAGE</a>
      </div>

      <div className={styles.tiles}>
        <div className={styles.tile}><b>{data.total}</b><small>training cameras</small></div>
        <div className={styles.tile}><b>{pct(data.lookup_frac)}</b><small>look-up fraction (pitch &gt; 15°, no context)</small></div>
        <div className={styles.tile}><b>{pct(data.plan?.importance_covered)}</b><small>importance covered</small></div>
        <div className={styles.tile}><b>{pct(data.plan?.lookup_frac)}</b><small>plan look-up fraction</small></div>
        <div className={styles.tile}><b>{pct(data.plan?.context_frac)}</b><small>plan context fraction</small></div>
        <div className={styles.tile}><b>{pct(data.plan?.outside_reach_frac)}</b><small>outside reach</small></div>
      </div>
      {!data.plan ? <div className={styles.notice}>views.json has no plan block (legacy or coverage planner): plan stats are unavailable.</div> : null}

      <div>
        <div className={styles.controlRow}>
          <button className={`${styles.btn} ${tab === "cameras" ? styles.btnOn : ""}`} aria-pressed={tab === "cameras"} onClick={() => setTab("cameras")}>CAMERAS</button>
          <button className={`${styles.btn} ${tab === "bench" ? styles.btnOn : ""}`} aria-pressed={tab === "bench"} onClick={() => setTab("bench")}>BENCH ({data.bench.length})</button>
          {data.suites.length ? (
            <button className={styles.btn + (tab === "suite" ? " " + styles.btnOn : "")} aria-pressed={tab === "suite"} onClick={() => setTab("suite")}>SUITE ({data.suites.length})</button>
          ) : null}
        </div>
        <section className={styles.section}>
          {tab === "cameras" ? (
            <div className={styles.body}>
              {!data.views_found ? <div className={styles.notice}>No splat/views.json for this run.</div> : null}
              <CameraView data={data} hidden={hidden} />
              <div className={styles.tableWrap}>
                <table>
                  <thead>
                    <tr><th>SHOW</th><th>COMPONENT</th><th>COUNT</th><th>PITCH MIN</th><th>PITCH MEAN</th><th>PITCH MAX</th></tr>
                  </thead>
                  <tbody>
                    {data.components.map((c) => (
                      <tr key={c.component}>
                        <td>
                          <button className={`${styles.btn} ${hidden.has(c.component) ? "" : styles.btnOn}`} aria-pressed={!hidden.has(c.component)} onClick={() => toggle(c.component)}>
                            <span style={{ display: "inline-block", width: 8, height: 8, background: colorOf(names, c.component), marginRight: 6 }} />
                            {hidden.has(c.component) ? "OFF" : "ON"}
                          </button>
                        </td>
                        <td>{c.component}</td><td>{c.count}</td><td>{f1(c.pitch_min)}</td><td>{f1(c.pitch_mean)}</td><td>{f1(c.pitch_max)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : tab === "suite" ? (
            <SuitePanel suites={data.suites} />
          ) : (
            <BenchPanel data={data} variants={data.bench} />
          )}
        </section>
      </div>
    </div>
  );
}
