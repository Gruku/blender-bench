"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import styles from "./not-found.module.css";

const ERA_COUNT = 3;

function randomEra() {
  if (typeof crypto !== "undefined" && "getRandomValues" in crypto) {
    return crypto.getRandomValues(new Uint32Array(1))[0] % ERA_COUNT;
  }
  return Math.floor(Math.random() * ERA_COUNT);
}

function NeoGeoError() {
  return (
    <section className={`ng ng-frame ${styles.neoWindow}`} aria-label="NeoGeo 1995 error console">
      <div className="ng-title">
        BLENDER-BENCH :: SCENE RECOVERY
        <span className="id">SYS/404-NOT-FOUND</span>
      </div>
      <div className="ng-stamp">FILE LOST</div>
      <div className="ng-body">
        <nav className="ng-side" aria-label="Recovery options">
          <span className="lbl">RECOVERY</span>
          <Link className="ng-btn on" href="/">[F1] HOME</Link>
          <Link className="ng-btn" href="/gallery">[F2] GALLERY</Link>
          <Link className="ng-btn" href="/runs">[F3] RUN LOG</Link>
          <span className="lbl">STATUS</span>
          <span className={styles.neoStatus}>PATH: UNKNOWN<br />MODE: READ ONLY</span>
        </nav>
        <div className={`ng-crt ${styles.neoCrt}`}>
          <div className="hd">NEOGEO IN-HOUSE BUILD 0.95 / ERROR MONITOR</div>
          <p className={styles.neoCode}>404</p>
          <p className={styles.neoLead}>FATAL: REQUESTED SCENE DOES NOT EXIST</p>
          <div className={styles.neoTrace}>
            &gt; loading requested datablock... FAILED<br />
            &gt; scanning linked libraries... 0 matches<br />
            &gt; checking autosave... NO RECOVERY FILE<br />
            &gt; awaiting operator input <span className="cur" aria-hidden="true" />
          </div>
        </div>
      </div>
      <div className="ng-foot">
        <span>MEM 16384K</span><span>OBJECTS 000</span><span>ERRORS 001</span>
      </div>
    </section>
  );
}

function BlenderFourError() {
  return (
    <section className={`b4 b4-app ${styles.b4Window}`} aria-label="Blender 2.4 error window">
      <header className="b4-hdr">
        <div className="menu"><span>File</span><span>Add</span><span>Timeline</span><span>Game</span><span>Help</span></div>
        <span className="b4-drop">SR:404-MissingPage</span>
        <span className="right">Blender 2.49b</span>
      </header>
      <div className={`b4-vp ${styles.b4Viewport}`}>
        <div className={styles.b4Axes} aria-hidden="true"><span>X</span><span>Z</span></div>
        <div className={styles.b4Selection}>
          <span className={styles.b4Number}>404</span>
          <span className={styles.b4ObjectName}>MissingPage.001</span>
        </div>
        <p className={styles.b4Hint}>The requested object could not be found in this scene.</p>
      </div>
      <div className="b4-bw">
        <div className="b4-panel">
          <div className="ph">Scene recovery</div>
          <div className="b4-row">
            <Link className="b4-btn on" href="/">Return Home</Link>
            <Link className="b4-btn" href="/tasks">Browse Tasks</Link>
            <Link className="b4-btn" href="/gallery">Open Gallery</Link>
          </div>
        </div>
        <div className={`b4-panel ${styles.b4Stats}`}>
          <div className="ph">Transform Properties</div>
          <span className="b4-num">LocX <b>404.000</b></span>
          <span className="b4-num">Users <b>0</b></span>
        </div>
      </div>
    </section>
  );
}

function BlenderEightError() {
  return (
    <section className={`b8 b8-app ${styles.b8Window}`} aria-label="Blender 2.8 error workspace">
      <header className="b8-top">
        <span className="b8-logo" aria-hidden="true" />
        <div className="b8-menus"><span>File</span><span>Edit</span><span>Render</span><span>Window</span><span>Help</span></div>
        <span className="b8-tab on">Layout</span><span className="b8-tab">Modeling</span><span className="b8-tab">Shading</span>
      </header>
      <div className="b8-hdr">
        <span className="b8-wg on">Object Mode</span><span className="b8-lbl">View</span><span className="b8-lbl">Select</span><span className="b8-lbl">Add</span>
        <span className="right">Collection / Missing Page</span>
      </div>
      <div className={styles.b8Workspace}>
        <div className={styles.b8Viewport}>
          <div className={styles.b8Grid} aria-hidden="true" />
          <div className={styles.b8Gizmo} aria-hidden="true"><i /><i /><i /></div>
          <div className={styles.b8Message}>
            <span className={styles.b8Code}>404</span>
            <strong>Nothing in this viewport</strong>
            <span>The page may have been moved, renamed, or never modeled.</span>
          </div>
        </div>
        <aside className={styles.b8Outliner}>
          <div>Scene Collection</div><div className={styles.b8Indented}>▾ Collection</div><div className={styles.b8Missing}>◌ MissingPage</div>
        </aside>
      </div>
      <footer className="b8-foot">
        <Link className="b8-vote" href="/">Back to Blender-Bench</Link>
        <Link className="b8-wg" href="/sandbox">Open Sandbox</Link>
        <span className="status">Objects 0 / Verts 0 / Errors 1</span>
      </footer>
    </section>
  );
}

const ERAS = [NeoGeoError, BlenderFourError, BlenderEightError];

export default function NotFound() {
  const [era, setEra] = useState(0);

  useEffect(() => setEra(randomEra()), []);

  const ErrorPage = ERAS[era];
  const rollAgain = () => setEra((current) => (current + 1 + randomEra() % (ERA_COUNT - 1)) % ERA_COUNT);

  return (
    <main className={styles.page}>
      <div className={styles.eyebrow}>BLENDER-BENCH · LOST BETWEEN ERAS</div>
      <ErrorPage />
      <button className={styles.shuffle} type="button" onClick={rollAgain}>
        ↻ show another error era
      </button>
    </main>
  );
}
