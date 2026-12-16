"use client";
// User intent: show the live splat and each splat_bench variant of one run side by side in the real splat viewer, with
// one shared camera (move any viewer, the others follow). Full window, viewers edge to edge; the numbers table is folded
// away behind INFO so the splats get the screen. Ranking is per camera view and saves itself: position the camera, press
// RANK under the viewers from best to worst, and the order is stored with that camera as a numbered view. Moving the camera
// starts a fresh ranking (a new view); a view's number brings the camera and its ranking back, to re-rank or to rank a
// different selection of variants from the same spot.
// Positions: every distinct camera of the run (ranked views plus cameras saved alone) is a numbered POSITION. RATE POSITIONS
// steps a set of variants through them: each viewer jumps to the position, the user ranks by clicking viewers or pressing
// their number, and a finished ranking moves on to the next position by itself. Same picks format as before.
import { useEffect, useMemo, useRef, useState } from "react";
import SplatViewer, { type SplatSync } from "./SplatViewer";
import styles from "./SplatBenchCompare.module.css";
import SplatFidelity from "./SplatFidelity";
import SplatShare from "./SplatShare";
import { heroNav, type NavState } from "@/lib/splatNav";
import type { PickNav, SplatPick } from "@/lib/splatPicks";
import { MERGE, buildPositions, nextIndex, pickAt, positionAt, prevIndex, rankComplete, setKey, skipped, startIndex, viewFor, type MergeLevel, type Position, type SavedPosition } from "@/lib/splatPositions";
import type { BenchVariant, InspectorData } from "@/lib/splatInspect";

const LIVE = "live";
const MAX = 10;
const DEFAULT_SHOWN = 6; // ten viewers at once is heavy, so more than six is opt-in
const RECORDER = "__picks";
const name = (id: string) => (id === LIVE ? "published" : id);
const f1 = (n: number | null | undefined) => (n == null ? "-" : n.toFixed(1));

function makeBus() {
  const subs = new Map<string, (nav: NavState) => void>();
  return {
    publish: (from: string, nav: NavState) => subs.forEach((fn, id) => id !== from && fn(nav)),
    subscribe: (id: string, fn: (nav: NavState) => void) => {
      subs.set(id, fn);
      return () => void subs.delete(id);
    },
  };
}

const BASELINE = "importance";
const total = (v: BenchVariant) => (v.gpu_minutes.render ?? 0) + (v.gpu_minutes.train ?? 0);
const delta = (v: number | null | undefined, base: number | null | undefined, digits = 1) => {
  if (v == null || base == null) return "";
  const d = v - base;
  return ` (${d >= 0 ? "+" : ""}${d.toFixed(digits)})`;
};
const hero = (x?: BenchVariant) => x?.components.find((c) => c.component === "hero")?.psnr_masked;
/** Columns for n viewers so the grid fills the window: 1, 2, 3, 2x2, 3x2, 4x2, 5x2. */
const columns = (n: number) => (n <= 3 ? Math.max(n, 1) : n === 4 ? 2 : n <= 6 ? 3 : n <= 8 ? 4 : 5);
const navOf = (n: NavState): PickNav => ({ pos: n.pos.toArray() as PickNav["pos"], quat: [n.quat.x, n.quat.y, n.quat.z, n.quat.w], dist: n.dist });
/** Key that picks the viewer in this place: 1-9, then 0 for the tenth. */
const keyLabel = (i: number) => String((i + 1) % 10);
const ADVANCE_MS = 450; // a finished ranking shows for a moment (Backspace still undoes it) before the next position opens
/** The camera still sits on a saved view (small tolerance, so a float round trip does not count as moving). */
function atView(n: NavState, v: PickNav) {
  const d = Math.hypot(n.pos.x - v.pos[0], n.pos.y - v.pos[1], n.pos.z - v.pos[2]);
  const dot = Math.abs(n.quat.x * v.quat[0] + n.quat.y * v.quat[1] + n.quat.z * v.quat[2] + n.quat.w * v.quat[3]);
  return d <= 1e-4 * Math.max(v.dist, 1e-6) && dot >= 1 - 1e-7;
}
const ordinal = (n: number) => `${n}${n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th"}`;
type Tally = { firsts: number; seen: number; sum: number };
/** Per variant: times 1st, times on screen, and the sum of its places. Variants on screen but left unranked sit below
 *  every ranked one and share the remaining places (so with 2 of 5 ranked, the other three each count as 4th). */
function tally(picks: SplatPick[]) {
  const m = new Map<string, Tally>();
  for (const p of picks) {
    const k = p.ranking.length;
    const tied = (k + 1 + p.shown.length) / 2;
    for (const id of p.shown) {
      const i = p.ranking.indexOf(id);
      const t = m.get(id) ?? { firsts: 0, seen: 0, sum: 0 };
      t.seen += 1;
      t.sum += i < 0 ? tied : i + 1;
      if (i === 0) t.firsts += 1;
      m.set(id, t);
    }
  }
  return m;
}
const avg = (t: Tally) => t.sum / t.seen;
const score = (t?: Tally) => (t ? `${avg(t).toFixed(1)} · ${t.firsts}/${t.seen}` : "-");

/** Every saved ranking of this run, grouped by the view it was made from. */
function PickList({ picks, viewNo, cur, onGo, onRemove }: { picks: SplatPick[]; viewNo: (view: string) => number; cur: string | null; onGo: (view: string) => void; onRemove: (p: SplatPick) => void }) {
  const t = tally(picks);
  const ids = [...t.keys()].sort((a, b) => avg(t.get(a)!) - avg(t.get(b)!));
  const rows = [...picks].sort((a, b) => viewNo(a.view) - viewNo(b.view));
  return (
    <>
      <h2 className={styles.gap}>RANKINGS BY EYE · average place · times 1st / times on screen · unranked variants count as below the ranked ones</h2>
      {!picks.length && <span className={styles.dim}>None yet. Find a position where the variants differ, rank them from best to worst, it saves itself.</span>}
      {!!picks.length && (
        <>
          <div className={styles.tallies}>{ids.map((id) => <span key={id}><b>{name(id)}</b> {score(t.get(id))}</span>)}</div>
          <table>
            <thead><tr>{["position", "ranking, best first", "below, tied", "when", ""].map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} className={p.view === cur ? styles.baseRow : undefined}>
                  <td>{viewNo(p.view) || "-"}</td>
                  <td className={styles.wrap}>{p.ranking.map((id, k) => <span key={id} className={styles.place}><b>{k + 1}</b> {name(id)}</span>)}</td>
                  <td className={`${styles.wrap} ${styles.dim}`}>{p.shown.filter((s) => !p.ranking.includes(s)).map(name).join(", ") || "-"}</td>
                  <td>{p.at.slice(0, 16).replace("T", " ")}</td>
                  <td>
                    <button className={styles.btn} disabled={!viewNo(p.view)} onClick={() => onGo(p.view)}>GO TO POSITION</button>{" "}
                    <button className={styles.btn} onClick={() => onRemove(p)}>REMOVE</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

/** Quality against GPU time for every variant of the run, cheapest first; differences are to the baseline variant. */
function InfoTable({ all, picks }: { all: BenchVariant[]; picks: SplatPick[] }) {
  const t = tally(picks);
  const rows = [...all].sort((a, b) => total(a) - total(b));
  const base = all.find((v) => v.variant === BASELINE);
  const slowest = Math.max(...rows.map(total), 1e-9);
  return (
    <>
      <h2>QUALITY VS GPU TIME · differences to "{BASELINE}" (today's settings)</h2>
      <table>
        <thead>
          <tr>
            {["variant", "views", "spp", "render min", "train min", "total min", "", "V-PSNR dB", "worst 10% dB", "hero dB", "splats", "floaters", "by eye"].map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((v) => (
            <tr key={v.variant} className={v.variant === BASELINE ? styles.baseRow : undefined}>
              <td><b>{v.variant}</b></td>
              <td>{v.n_train ?? "-"}</td>
              <td>{v.samples ?? "-"}</td>
              <td>{f1(v.gpu_minutes.render)}</td>
              <td>{f1(v.gpu_minutes.train)}</td>
              <td><b>{f1(total(v))}</b>{base && v !== base ? delta(total(v), total(base)) : ""}</td>
              <td><div className={styles.track}><div className={styles.fill} style={{ width: `${(100 * total(v)) / slowest}%` }} /></div></td>
              <td><b>{f1(v.v_weighted_psnr)}</b>{v !== base ? delta(v.v_weighted_psnr, base?.v_weighted_psnr, 2) : ""}</td>
              <td>{f1(v.worst_decile_psnr)}{v !== base ? delta(v.worst_decile_psnr, base?.worst_decile_psnr) : ""}</td>
              <td>{f1(hero(v))}{v !== base ? delta(hero(v), hero(base)) : ""}</td>
              <td>{v.splats == null ? "-" : `${Math.round(v.splats / 1000)}k`}</td>
              <td>{v.floater_mass_frac == null ? "-" : v.floater_mass_frac.toExponential(1)}</td>
              <td>{score(t.get(v.variant))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <small className={styles.note}>GPU minutes are the training-view render and Brush training only; the probe views used for scoring are shared by the variants and left out.</small>
    </>
  );
}

export default function SplatBenchCompare({ run }: { run: string }) {
  const [data, setData] = useState<InspectorData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<string[] | null>(null);
  const [linked, setLinked] = useState(true);
  const [info, setInfo] = useState(false);
  const [picks, setPicks] = useState<SplatPick[]>([]);
  const [saved, setSaved] = useState<SavedPosition[]>([]);
  const [draft, setDraft] = useState<string[]>([]);
  // the saved view the camera sits on; null while the camera is somewhere not saved yet
  const [cur, setCur] = useState<string | null>(null);
  // a position saved without a ranking that the camera sits on (a ranked view finds its position by itself)
  const [curPosId, setCurPosId] = useState<string | null>(null);
  // RATE POSITIONS: the position being rated; equal to the number of positions once all were visited; null when not rating
  const [rateIdx, setRateIdx] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [merge, setMerge] = useState<MergeLevel>("tight");
  const curRef = useRef<string | null>(null);
  const curNav = useRef<PickNav | null>(null);
  const posNav = useRef<PickNav | null>(null);
  const picksRef = useRef<SplatPick[]>([]);
  const draftRef = useRef<string[]>([]);
  const rateRef = useRef<number | null>(null);
  const advTok = useRef(0);
  const stripRef = useRef<HTMLDivElement>(null);
  const lastOn = useRef<string | undefined>(undefined);
  const down = useRef<{ x: number; y: number; t: number } | null>(null);
  const ownSave = useRef(false);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef<{ nPos: number; move: (to: number) => void }>({ nPos: 0, move: () => undefined });
  const act = useRef<{ key: (e: KeyboardEvent) => void; step: (dir: 1 | -1) => void }>({ key: () => undefined, step: () => undefined });
  const applyPicks = (fn: (all: SplatPick[]) => SplatPick[]) => setPicks((picksRef.current = fn(picksRef.current)));
  const putDraft = (d: string[]) => {
    draftRef.current = d;
    setDraft(d);
  };
  const clearAdvance = () => void advTok.current++;
  const leaveView = () => {
    curRef.current = null;
    curNav.current = null;
    posNav.current = null;
    setCur(null);
    setCurPosId(null);
    putDraft([]);
  };
  const bus = useMemo(makeBus, []);
  const navRef = useRef<NavState | null>(null);
  // ?show=a,b,c opens the page on a chosen set of variants (a link to one specific comparison)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("show");
    if (q) setShown(q.split(",").filter(Boolean).slice(0, MAX));
    const m = window.localStorage.getItem("splatMerge");
    if (m && m in MERGE) setMerge(m as MergeLevel);
  }, []);
  const picksUrl = `/api/dev/splat-picks/${encodeURIComponent(run)}`;

  useEffect(
    () =>
      bus.subscribe(RECORDER, (n) => {
        navRef.current = n;
        // moving the camera leaves the saved view and position: a new position, so the ranking starts empty again
        if (curRef.current != null && !(curNav.current && atView(n, curNav.current))) leaveView();
        else if (curRef.current == null && posNav.current && !atView(n, posNav.current)) leaveView();
      }),
    [bus],
  );
  useEffect(() => {
    fetch(picksUrl, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { picks: [] }))
      .then((d: { picks: SplatPick[]; positions?: SavedPosition[] }) => {
        applyPicks(() => d.picks ?? []);
        setSaved(d.positions ?? []);
      })
      .catch(() => applyPicks(() => []));
  }, [picksUrl]);

  useEffect(() => {
    fetch(`/api/dev/splat-inspect/${encodeURIComponent(run)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: InspectorData) => setData(d))
      .catch((e) => setError(e instanceof Error ? e.message : "load failed"));
  }, [run]);

  // cheapest first, so the grid reads left to right from fastest to today's settings
  const variants = useMemo(() => (data?.bench ?? []).filter((v) => v.has_lod).sort((a, b) => total(a) - total(b)), [data]);
  const options = useMemo(() => [...variants.map((v) => v.variant), LIVE], [variants]);
  const active = shown ? shown.filter((id) => options.includes(id)) : options.slice(0, DEFAULT_SHOWN);
  const positions = useMemo(() => buildPositions(picks, saved, merge), [picks, saved, merge]);
  const syncs = useMemo(() => {
    const m = new Map<string, SplatSync>();
    // the start camera is remembered too, so a ranking made before any camera move still knows its view
    for (const id of options) m.set(id, { id, ...bus, init: (n) => void (navRef.current ??= n) });
    return m;
  }, [options, bus]);

  // on a saved view the ranking shown is the one stored for exactly the variants now on screen (none yet: start empty)
  const activeKey = setKey(active);
  useEffect(() => {
    if (ownSave.current) return void (ownSave.current = false); // the view was just created by a press: keep what is pressed
    if (cur == null) return;
    putDraft(picksRef.current.find((p) => p.view === cur && setKey(p.shown) === activeKey)?.ranking ?? []);
  }, [cur, activeKey]);

  // keys act on the latest render's state through this ref, so the listener is attached once
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey || t?.closest?.("input, textarea, select, [contenteditable]")) return;
      if (e.key === "Enter" && t?.closest?.("button, a")) return; // Enter on a focused button presses that button
      act.current.key(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => () => clearAdvance(), []);
  // the position strip is one scrolling line: keep the current position in view
  useEffect(() => {
    const on = stripRef.current?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (!on || !stripRef.current || on.dataset.pos === lastOn.current) return;
    lastOn.current = on.dataset.pos;
    stripRef.current.scrollLeft = on.offsetLeft - stripRef.current.clientWidth / 2;
  });

  if (!data) return <div className={styles.root}><div className={styles.empty}>{error ? `Could not load ${run}: ${error}`: "Loading…"}</div></div>;
  const toggle = (id: string) =>
    setShown((cur) => {
      const now = cur ?? options.slice(0, DEFAULT_SHOWN);
      if (now.includes(id)) return now.filter((x) => x !== id);
      return now.length >= MAX ? now : options.filter((x) => x === id || now.includes(x));
    });
  const src = (id: string) =>
    id === LIVE
      ? `/api/splat/${encodeURIComponent(run)}`
      : `/api/dev/splat-bench/${encodeURIComponent(run)}/${encodeURIComponent(id)}`;
  const base = variants.find((v) => v.variant === BASELINE);
  const cols = columns(active.length);
  const canPick = linked && active.length >= 2;
  const ranking = draft.filter((id) => active.includes(id));
  const nPos = positions.length;
  const rating = rateIdx != null && rateIdx < nPos;
  const rateDone = rateIdx != null && rateIdx >= nPos;
  const posNo = (view: string) => positions.findIndex((p) => p.views.includes(view)) + 1;
  const posIdxOfCurrent = cur != null ? positions.findIndex((p) => p.views.includes(cur)) : curPosId ? positions.findIndex((p) => p.id === curPosId || p.saved.includes(curPosId)) : -1;
  const activePos = rating ? rateIdx : posIdxOfCurrent;
  const rankedFlags = positions.map((p) => !!pickAt(p, picks, active));
  const nRanked = rankedFlags.filter(Boolean).length;
  const saved1 = cur == null ? undefined : picks.find((p) => p.view === cur && setKey(p.shown) === activeKey);
  /** Store the order for the variants on screen at this camera; saves run one after another so fast presses land on one view. */
  const persist = (next: string[], shownNow: string[]) => {
    const key = setKey(shownNow);
    chain.current = chain.current
      .then(async () => {
        const view = curRef.current;
        if (!next.length) {
          const rec = picksRef.current.find((p) => p.view === view && setKey(p.shown) === key);
          if (!rec) return;
          const r = await fetch(`${picksUrl}?id=${encodeURIComponent(rec.id)}`, { method: "DELETE" });
          if (!r.ok) return;
          applyPicks((all) => all.filter((p) => p.id !== rec.id));
          if (!picksRef.current.some((p) => p.view === view)) leaveView();
          return;
        }
        const n = navRef.current;
        const r = await fetch(picksUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ranking: next, shown: shownNow, nav: n ? navOf(n) : null, view: view ?? undefined }) });
        if (!r.ok) return;
        const { pick } = (await r.json()) as { pick: SplatPick };
        applyPicks((all) => [...all.filter((p) => !(p.view === pick.view && setKey(p.shown) === setKey(pick.shown))), pick]);
        if (curRef.current !== pick.view) {
          ownSave.current = true;
          curRef.current = pick.view;
          curNav.current = pick.nav;
          setCur(pick.view);
        }
      })
      .catch(() => undefined);
  };
  const setRanking = (next: string[]) => {
    clearAdvance(); // any change to the ranking cancels a pending move to the next position
    putDraft(next);
    persist(next, active);
  };
  /** Add a variant as the next rank, or take it out again. Used by the RANK buttons, clicking a viewer and the number keys. */
  const rank = (id: string) => {
    if (!canPick || rateDone) return;
    const now = draftRef.current.filter((x) => active.includes(x));
    const next = now.includes(id) ? now.filter((x) => x !== id) : [...now, id];
    setRanking(next);
    if (rating && next.length > now.length && rankComplete(active.length, next.length)) {
      // all but the last one ranked: show the result a moment, then open the next position once it is saved
      const tok = advTok.current;
      window.setTimeout(() => void chain.current.then(() => advTok.current === tok && act.current.step(1)), ADVANCE_MS);
    }
  };
  const goTo = (view: string) => {
    const nav = picksRef.current.find((p) => p.view === view)?.nav ?? null;
    if (nav) {
      const n = heroNav(nav.pos, nav.quat, nav.dist);
      navRef.current = n;
      bus.publish(RECORDER, n);
    }
    curRef.current = view;
    curNav.current = nav;
    setCur(view);
    return nav;
  };
  /** Every viewer jumps to this position; a ranked one reopens the view holding the ranking of the shown set. */
  const goToPosition = (pos: Position) => {
    clearAdvance();
    setNote("");
    const view = viewFor(pos, picksRef.current, active);
    if (view) {
      posNav.current = goTo(view);
    } else {
      const n = heroNav(pos.nav.pos, pos.nav.quat, pos.nav.dist);
      navRef.current = n;
      bus.publish(RECORDER, n);
      curRef.current = null;
      curNav.current = null;
      posNav.current = pos.nav;
      setCur(null);
      putDraft([]);
    }
    setCurPosId(pos.id);
  };
  // RATE POSITIONS. Moves wait for pending saves, so a ranking is always stored at the position it was made at.
  const moveRate = (to: number) => {
    clearAdvance();
    const j = Math.max(0, Math.min(to, nPos));
    rateRef.current = j;
    setRateIdx(j);
    if (j < nPos) goToPosition(positions[j]);
    else leaveView();
  };
  const startRate = () => moveRate(startIndex(rankedFlags));
  const stopRate = () => {
    clearAdvance();
    rateRef.current = null;
    setRateIdx(null);
  };
  const changeMerge = (l: MergeLevel) => {
    stopRate(); // position numbers change, so a rating in progress would point at another place
    leaveView();
    setMerge(l);
    window.localStorage.setItem("splatMerge", l);
  };
  const afterSaves = (fn: () => void) => void chain.current.then(fn);
  const step = (dir: 1 | -1) => {
    clearAdvance();
    afterSaves(() => {
      const i = rateRef.current;
      if (i == null) return;
      // the latest render's positions: a ranking just saved can have created one
      const n = latest.current.nPos;
      latest.current.move(dir > 0 ? nextIndex(i, n) : prevIndex(i, n));
    });
  };
  const selectPosition = (i: number) => {
    if (rateRef.current == null) return goToPosition(positions[i]);
    clearAdvance();
    afterSaves(() => latest.current.move(i));
  };
  const savePosition = async () => {
    const n = navRef.current;
    if (!n) return;
    const nav = navOf(n);
    const at = positionAt(positions, nav, merge);
    if (at >= 0) {
      goToPosition(positions[at]);
      setNote(`already saved as position ${at + 1}`);
      return;
    }
    const r = await fetch(picksUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ position: nav }) });
    if (!r.ok) return setNote("could not save the position");
    const { position } = (await r.json()) as { position: SavedPosition };
    setSaved((all) => [...all, position]);
    posNav.current = position.nav;
    setCurPosId(position.id);
    setNote("position saved");
  };
  const removePosition = async () => {
    const pos = positions[activePos];
    if (!pos) return;
    for (const v of pos.views) await fetch(`${picksUrl}?view=${encodeURIComponent(v)}`, { method: "DELETE" });
    for (const id of pos.saved) await fetch(`${picksUrl}?position=${encodeURIComponent(id)}`, { method: "DELETE" });
    applyPicks((all) => all.filter((p) => !pos.views.includes(p.view)));
    setSaved((all) => all.filter((s) => !pos.saved.includes(s.id)));
    leaveView();
  };
  const removePick = async (p: SplatPick) => {
    const r = await fetch(`${picksUrl}?id=${encodeURIComponent(p.id)}`, { method: "DELETE" });
    if (!r.ok) return;
    applyPicks((all) => all.filter((x) => x.id !== p.id));
    if (p.view === cur && !picksRef.current.some((x) => x.view === cur)) leaveView();
    else if (p.id === saved1?.id) putDraft([]);
  };
  const goToView = (view: string) => {
    const i = posNo(view) - 1;
    if (i >= 0) selectPosition(i);
  };
  // refreshed every render; the timers and key listener above call through these
  latest.current = { nPos, move: moveRate };
  act.current = {
    step,
    key: (e) => {
      const digit = /^(?:Digit|Numpad)(\d)$/.exec(e.code);
      if (digit && !e.shiftKey) {
        if (e.repeat) return;
        const id = active[(Number(digit[1]) + 9) % 10];
        if (id) {
          e.preventDefault();
          rank(id);
        }
      } else if (e.key === "Backspace" && ranking.length && canPick && !rateDone) {
        e.preventDefault();
        setRanking(ranking.slice(0, -1));
      } else if (rateIdx != null && (e.key === "Enter" || e.key === "ArrowRight")) {
        e.preventDefault();
        step(1);
      } else if (rateIdx != null && e.key === "ArrowLeft") {
        e.preventDefault();
        step(-1);
      } else if (rateIdx == null && nPos > 0 && (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "Enter")) {
        // outside RATE POSITIONS the arrows still walk the saved positions, from the one on screen (or the first/last)
        e.preventDefault();
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        selectPosition(activePos < 0 ? (dir > 0 ? 0 : nPos - 1) : (activePos + dir + nPos) % nPos);
      }
    },
  };

  const state = note
    ? note
    : rating && posIdxOfCurrent !== rateIdx
      ? `camera moved off position ${rateIdx + 1} · a ranking now saves a new position`
    : !canPick
      ? "link the cameras and show two or more variants to rank"
      : activePos < 0 && cur == null
        ? "new position · rank the viewers best first (click one, press its number, or RANK); it saves itself"
        : `position ${activePos + 1} · ${saved1 ? (ranking.length < active.length ? `saved, ${ranking.length} ranked, the other ${active.length - ranking.length} below them` : "saved, all ranked") : "not ranked yet for this selection"}`;
  const movedOff = rating && posIdxOfCurrent !== rateIdx;
  /** Average place of each shown variant over the positions ranked for exactly this set. */
  const summary = (() => {
    const t = tally(positions.flatMap((p) => pickAt(p, picks, active) ?? []));
    return active.filter((id) => t.has(id)).sort((a, b) => avg(t.get(a)!) - avg(t.get(b)!)).map((id) => `${name(id)} ${avg(t.get(id)!).toFixed(1)}`);
  })();
  const skippedNow = skipped(rankedFlags);

  return (
    <div className={styles.root}>
      <div className={styles.bar}>
        <b>SPLAT VARIANTS</b>
        <span className={styles.run} title={run}>{run}</span>
        {options.map((id) => (
          <button key={id} className={`${styles.btn} ${active.includes(id) ? styles.btnOn : ""}`} aria-pressed={active.includes(id)} onClick={() => toggle(id)}>
            {id === LIVE ? "published" : id}
          </button>
        ))}
        <span className={styles.spacer} />
        <button className={`${styles.btn} ${linked ? styles.btnOn : ""}`} aria-pressed={linked} onClick={() => setLinked((l) => !l)}>LINK CAMERAS</button>
        <button className={`${styles.btn} ${info ? styles.btnOn : ""}`} aria-pressed={info} aria-expanded={info} onClick={() => setInfo((i) => !i)}>INFO · {picks.length} RANKINGS</button>
        <a className={styles.btn} href={`/dev/splats/${encodeURIComponent(run)}`}>INSPECTOR</a>
        <a className={styles.btn} href="/dev/splats">RELEASE</a>
        <SplatFidelity run={run} anchorRunnerId={null} buttonClassName={styles.btn} />
        <SplatShare run={run} buttonClassName={styles.btn} />
      </div>
      <div className={styles.bar}>
        <b>POSITIONS</b>
        <div className={styles.strip} ref={stripRef}>
          {positions.map((p, i) => {
            const has = rankedFlags[i];
            return (
              <button key={p.id} data-pos={p.id} className={`${styles.btn} ${styles.pos} ${i === activePos ? styles.btnOn : ""}`} aria-pressed={i === activePos} disabled={!linked} title={has ? "Ranked for the variants on screen" : "Saved position, not ranked yet for the variants on screen"} onClick={() => selectPosition(i)}>
                {i + 1}{has ? " ✓" : ""}
              </button>
            );
          })}
          {!positions.length && <span className={styles.dim}>none saved yet</span>}
        </div>
        <button className={styles.btn} disabled={!linked} title="Remember the camera as it is now as a position, without ranking" onClick={savePosition}>SAVE POSITION</button>
        <span className={styles.dim} title="How alike two cameras must be to count as one position">MERGE NEARBY</span>
        {(Object.keys(MERGE) as MergeLevel[]).map((l) => (
          <button key={l} className={`${styles.btn} ${merge === l ? styles.btnOn : ""}`} aria-pressed={merge === l} title={`Cameras within ${MERGE[l].fraction * 100}% of the scene size and ${MERGE[l].deg} degrees count as one position`} onClick={() => changeMerge(l)}>
            {l.toUpperCase()}
          </button>
        ))}
      </div>
      <div className={styles.bar}>
        <b>RATE</b>
        {rateIdx == null && (
          <button className={styles.btn} disabled={!canPick || !nPos} title={nPos ? "Step through every saved position with the variants on screen, ranking each" : "Rank a view or press SAVE POSITION first"} onClick={startRate}>
            RATE POSITIONS
          </button>
        )}
        {rateIdx != null && <button className={styles.btn} onClick={stopRate}>EXIT RATING</button>}
        {rating && (
          <>
            <b className={styles.rateNo}>Position {rateIdx + 1} of {nPos}</b>
            <span className={styles.dim}>{nRanked} ranked, {nPos - nRanked} not yet</span>
            <button className={styles.btn} disabled={rateIdx === 0} onClick={() => step(-1)}>← PREV</button>
            <button className={`${styles.btn} ${styles.nextBtn}`} onClick={() => step(1)}>{rankedFlags[rateIdx] ? "NEXT →" : "SKIP →"}</button>
            {movedOff && <button className={styles.btn} title="The camera was moved; go back to this position" onClick={() => goToPosition(positions[rateIdx])}>CAMERA MOVED · RESET</button>}
          </>
        )}
        {rateDone && (
          <>
            <b className={styles.rateNo}>Done · {nRanked} of {nPos} positions ranked for these {active.length} variants</b>
            {!!summary.length && <span>average place: {summary.join(" · ")}</span>}
            {!!skippedNow.length && <span className={styles.dim}>not ranked: {skippedNow.join(", ")}</span>}
            <button className={styles.btn} onClick={() => moveRate(prevIndex(nPos, nPos))}>← BACK</button>
            {!!skippedNow.length && <button className={styles.btn} onClick={() => moveRate(skippedNow[0] - 1)}>GO TO FIRST NOT RANKED</button>}
          </>
        )}
        <span className={styles.spacer} />
        {!rateDone && <span className={styles.dim}>{state}</span>}
        <button className={styles.btn} disabled={!ranking.length} title="Remove the ranking of the variants on screen for this position" onClick={() => setRanking([])}>CLEAR RANKING</button>
        <button className={styles.btn} disabled={activePos < 0} title="Delete this position and all its rankings" onClick={removePosition}>DELETE POSITION</button>
      </div>
      <div className={styles.keysBar}>
        <b>KEYS</b>
        <span><kbd className={styles.kbd}>1</kbd>-<kbd className={styles.kbd}>9</kbd> <kbd className={styles.kbd}>0</kbd> or a click on a viewer: next rank to that viewer</span>
        <span><kbd className={styles.kbd}>Backspace</kbd> undo last rank</span>
        <span><kbd className={styles.kbd}>←</kbd> <kbd className={styles.kbd}>→</kbd> / <kbd className={styles.kbd}>Enter</kbd> previous / next position</span>
      </div>
      <div className={styles.stage}>
        {!active.length && <div className={styles.empty}>{variants.length ? "Pick a variant above." : "No splat_bench variant of this run has a lod/ tree yet."}</div>}
        <div className={styles.grid} style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${Math.ceil(active.length / cols) || 1}, minmax(0, 1fr))` }}>
          {active.map((id, i) => {
            const v = variants.find((x) => x.variant === id);
            const place = ranking.indexOf(id);
            return (
              <div key={id} className={styles.cell}>
                <div
                  className={styles.view}
                  onPointerDownCapture={(e) => (down.current = { x: e.clientX, y: e.clientY, t: performance.now() })}
                  onPointerUpCapture={(e) => {
                    // a click without a drag ranks this viewer; a drag is the camera
                    const d = down.current;
                    down.current = null;
                    if (!d || e.button !== 0 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5 || performance.now() - d.t > 500) return;
                    if ((e.target as Element).closest("button, a, input, [data-testid='splat-anchors']")) return;
                    rank(id);
                  }}
                >
                  <SplatViewer splatSrc={src(id)} label={id === LIVE ? "published" : id} autoRotate={false} sync={linked ? syncs.get(id) : undefined} anchors={id === LIVE ? { run, runnerId: null } : undefined} />
                  {canPick && <div className={`${styles.badge} ${place >= 0 ? styles.badgeOn : ""}`}>{place >= 0 ? ordinal(place + 1) : keyLabel(i)}</div>}
                </div>
                <div className={styles.cap}>
                  <kbd className={styles.kbd}>{keyLabel(i)}</kbd>
                  <b>{id === LIVE ? "published splat" : id}</b>
                  {v ? (
                    <>
                      <span>{v.n_train ?? "-"} views · {v.samples ?? "-"} spp</span>
                      <span>{f1(total(v))} min{base && v !== base ? delta(total(v), total(base)) : ""}</span>
                      <span>{f1(v.v_weighted_psnr)} dB{v !== base ? delta(v.v_weighted_psnr, base?.v_weighted_psnr, 2) : ""}</span>
                    </>
                  ) : (
                    <span className={styles.dim}>what the site shows today</span>
                  )}
                  <button className={`${styles.btn} ${styles.best} ${place >= 0 ? styles.btnOn : ""}`} disabled={!canPick} aria-pressed={place >= 0} title={canPick ? "Click the viewers (or press their numbers) from best to worst; again to take one out. Saved as you press." : "Link the cameras and show at least two variants to rank"} onClick={() => rank(id)}>
                    {place >= 0 ? ordinal(place + 1) : "RANK"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {info && (
          <div className={styles.info}>
            {(data.bench ?? []).length ? <InfoTable all={data.bench} picks={picks} /> : "No bench data for this run."}
            <PickList picks={picks} viewNo={posNo} cur={cur} onGo={goToView} onRemove={removePick} />
          </div>
        )}
      </div>
    </div>
  );
}
