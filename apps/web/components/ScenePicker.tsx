"use client";
// User intent: choosing a scene is the first step on the Sandbox and the Gallery, so it must be a browsable picker, not a
// 60-row text dropdown: previews, search, filters, a visible sort, the odd internal ids kept apart, keyboard-first, a
// full-screen sheet on a phone. One component for both pages.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import AnimatedTaskIcon from "./AnimatedTaskIcon";
import { imageUrl } from "@/lib/imageUrl";
import {
  NO_FILTERS,
  SCENE_SORTS,
  categoryCounts,
  filtersActive,
  isInternalScene,
  moveActive,
  toggled,
  viewScenes,
  type SceneEntry,
  type SceneFilters,
  type SceneSort,
} from "@/lib/scenePicker";

const ALL_ID = "all";
const STATUS_TEXT: Record<string, string> = { calibration: "CALIBRATION", archived: "ARCHIVED", untracked: "NO TASK FILE" };

function plural(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

function Thumb({ entry, small }: { entry: SceneEntry; small?: boolean }) {
  const widths = small ? null : `${imageUrl(entry.thumb ?? undefined, 160)} 160w, ${imageUrl(entry.thumb ?? undefined, 320)} 320w, ${imageUrl(entry.thumb ?? undefined, 640)} 640w`;
  return (
    <span className={small ? "sp-thumb sp-thumb-sm" : "sp-thumb"} style={entry.lqip ? { backgroundImage: `url(${entry.lqip})` } : undefined}>
      {entry.thumb ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          alt=""
          loading="lazy"
          decoding="async"
          src={imageUrl(entry.thumb, 160)}
          srcSet={widths ?? undefined}
          sizes={small ? undefined : "160px"}
        />
      ) : (
        <span className="sp-nothumb">{entry.id === ALL_ID ? "ALL" : small ? "" : "NO RENDER"}</span>
      )}
    </span>
  );
}

export type ScenePickerProps = {
  scenes: SceneEntry[];
  /** Selected scene id, ALL_ID ("all") for the all-scenes option, or null when none is picked yet. */
  value: string | null;
  onSelect: (id: string) => void;
  /** Adds an "All scenes" card first (selects "all"); its count is the total runs. */
  all?: { runs: number };
  /** Sentence explaining the check mark on cards (scenes carrying `matchup`); omit when no card has one. */
  matchLegend?: string | null;
  /** What a count counts, singular. */
  noun?: string;
  ariaLabel?: string;
};

export default function ScenePicker({ scenes, value, onSelect, all, matchLegend, noun = "run", ariaLabel = "Scene" }: ScenePickerProps) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [filters, setFilters] = useState<SceneFilters>(NO_FILTERS);
  const [sort, setSort] = useState<SceneSort>("runs");
  const [active, setActive] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const keyRef = useRef<(ev: KeyboardEvent) => void>(() => {});

  const allEntry: SceneEntry | null = useMemo(
    () => (all ? { id: ALL_ID, title: "All scenes", category: "", runs: all.runs, status: "active", animated: false, deliverable: "scene", thumb: null, lqip: null, newest: "" } : null),
    [all],
  );
  const current = value === ALL_ID ? allEntry : (scenes.find((s) => s.id === value) ?? null);
  const view = useMemo(() => viewScenes(scenes, filters, sort, value), [scenes, filters, sort, value]);
  const showAll = !!allEntry && !filtersActive(filters);
  const flat = useMemo(() => (showAll && allEntry ? [allEntry, ...view.flat] : view.flat), [showAll, allEntry, view.flat]);
  const renderGroups = useMemo(() => {
    const groups = view.groups.slice();
    if (showAll && allEntry) {
      if (groups[0]?.key === "main") groups[0] = { ...groups[0], entries: [allEntry, ...groups[0].entries] };
      else groups.unshift({ key: "main", label: "", entries: [allEntry] });
    }
    return groups;
  }, [view.groups, showAll, allEntry]);
  const indexOf = useMemo(() => new Map(flat.map((e, i) => [e.id, i])), [flat]);
  const categories = useMemo(() => categoryCounts(scenes.filter((s) => !isInternalScene(s) || filters.showInternal)), [scenes, filters.showInternal]);
  const hasMatch = scenes.some((s) => s.matchup !== undefined);

  // Focus goes back to the control once the page behind is live again (see the open effect's cleanup).
  const close = () => setOpen(false);
  const choose = (e: SceneEntry | undefined) => {
    if (!e) return;
    close();
    if (e.id !== value) onSelect(e.id);
  };
  const patch = (p: Partial<SceneFilters>) => {
    setFilters((f) => ({ ...f, ...p }));
    setActive(0);
  };

  // While open: the page behind is inert and does not scroll, the search box has focus, and every key goes to the picker
  // (window capture, so it works wherever focus sits and no viewer behind sees it). Closing restores all of it.
  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const inerted: Element[] = [];
    for (let node: Element | null = panelRef.current; node && node !== document.body; node = node.parentElement) {
      for (const sib of Array.from(node.parentElement?.children ?? [])) {
        if (sib !== node && !sib.hasAttribute("inert")) {
          sib.setAttribute("inert", "");
          inerted.push(sib);
        }
      }
    }
    const onKey = (ev: KeyboardEvent) => keyRef.current(ev);
    window.addEventListener("keydown", onKey, true);
    inputRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey, true);
      for (const el of inerted) el.removeAttribute("inert");
      document.body.style.overflow = prevOverflow;
      trigger?.focus();
    };
  }, [open]);
  const openPicker = () => {
    // A fresh look starts with an empty search (sort, filters and the internal toggle are remembered).
    setFilters((f) => (f.query ? { ...f, query: "" } : f));
    setActive(Math.max(0, indexOf.get(value ?? "") ?? 0));
    setOpen(true);
  };

  // Keep the keyboard-active card in view.
  useEffect(() => {
    if (!open) return;
    const el = flat[active] && document.getElementById(`${uid}-opt-${flat[active].id}`);
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }, [open, active, flat, uid]);

  const columns = () => {
    const tpl = gridRef.current ? getComputedStyle(gridRef.current).gridTemplateColumns : "";
    return Math.max(1, tpl.split(" ").filter(Boolean).length);
  };

  keyRef.current = (ev: KeyboardEvent) => {
    const target = ev.target as HTMLElement;
    const inInput = target === inputRef.current;
    ev.stopPropagation(); // nothing behind the picker reacts to keys while it is open
    if (ev.key === "Escape") {
      ev.preventDefault();
      close();
    } else if (ev.key === "Tab") {
      const panel = panelRef.current;
      const stops = panel ? Array.from(panel.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])")) : [];
      if (!panel || !stops.length) return;
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!panel.contains(document.activeElement)) {
        ev.preventDefault();
        first.focus();
      } else if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      setActive((a) => moveActive(a, (ev.key === "ArrowDown" ? 1 : -1) * columns(), flat.length));
    } else if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight") && (!inInput || !filters.query)) {
      ev.preventDefault();
      setActive((a) => moveActive(a, ev.key === "ArrowRight" ? 1 : -1, flat.length));
    } else if (ev.key === "Enter" && (inInput || !target.closest?.("button, input, a"))) {
      ev.preventDefault();
      choose(flat[active]);
    } else if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey && target.tagName !== "INPUT" && ev.key !== " ") {
      inputRef.current?.focus(); // typing anywhere searches
    }
  };

  const legend = matchLegend && hasMatch ? matchLegend : null;
  const hiddenNote = view.hiddenInternal > 0 && !filters.showInternal;

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className="sp-ctl"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${ariaLabel}: ${current ? current.title : "none selected"}. Open the scene picker`}
        onClick={openPicker}
      >
        {current ? <Thumb entry={current} small /> : <span className="sp-thumb sp-thumb-sm" />}
        <span className="sp-ctl-text">
          <b>{current ? current.title : "— pick a scene —"}</b>
          <small>
            {current ? `${plural(current.runs, noun)}${current.category ? ` · ${current.category}` : ""}` : `${scenes.length} scenes · previews, search, filters`}
          </small>
        </span>
        <span className="sp-ctl-go">BROWSE ▾</span>
      </button>
      {open && (
          <div className="sp-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
            <div className="b4 sp-panel" ref={panelRef} role="dialog" aria-modal="true" aria-label="Choose a scene">
              <div className="sp-head">
                <b>CHOOSE A SCENE</b>
                <span className="sp-count" aria-live="polite">
                  {plural(view.shown, "scene")} shown
                </span>
                <button type="button" className="b4-btn sp-close" onClick={close}>✕ CLOSE</button>
              </div>
              <div className="sp-search">
                <input
                  ref={inputRef}
                  type="search"
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={`${uid}-list`}
                  aria-activedescendant={flat[active] ? `${uid}-opt-${flat[active].id}` : undefined}
                  aria-label="Search scenes by name, id or category"
                  placeholder="Type to search by name, id or category…"
                  autoComplete="off"
                  value={filters.query}
                  onChange={(e) => patch({ query: e.target.value })}
                />
              </div>
              <div className="sp-filters">
                <div className="sp-frow" role="group" aria-label="Sort scenes">
                  <span className="sp-flbl">SORT</span>
                  {SCENE_SORTS.map((s) => (
                    <button key={s.id} type="button" className={sort === s.id ? "b4-btn on" : "b4-btn"} aria-pressed={sort === s.id} onClick={() => { setSort(s.id); setActive(0); }}>
                      {s.label}
                    </button>
                  ))}
                </div>
                <div className="sp-frow sp-chips" role="group" aria-label="Filter by category">
                  <span className="sp-flbl">CATEGORY</span>
                  {categories.map((c) => (
                    <button key={c.category} type="button" className={filters.categories.includes(c.category) ? "b4-btn on" : "b4-btn"} aria-pressed={filters.categories.includes(c.category)} onClick={() => patch({ categories: toggled(filters.categories, c.category) })}>
                      {c.category} <small>{c.count}</small>
                    </button>
                  ))}
                </div>
                <div className="sp-frow sp-chips" role="group" aria-label="Filter by kind of task">
                  <span className="sp-flbl">ONLY</span>
                  <button type="button" className={filters.animatedOnly ? "b4-btn on" : "b4-btn"} aria-pressed={filters.animatedOnly} onClick={() => patch({ animatedOnly: !filters.animatedOnly })}>
                    ANIMATED
                  </button>
                  {(["scene", "glb"] as const).map((d) => (
                    <button key={d} type="button" className={filters.deliverables.includes(d) ? "b4-btn on" : "b4-btn"} aria-pressed={filters.deliverables.includes(d)} onClick={() => patch({ deliverables: toggled(filters.deliverables, d) })} title={d === "scene" ? "Tasks judged as a whole Blender scene" : "Tasks judged as a game-ready GLB asset"}>
                      {d === "scene" ? "SCENE TASKS" : "GLB ASSETS"}
                    </button>
                  ))}
                  {legend && (
                    <button type="button" className={filters.matchOnly ? "b4-btn on" : "b4-btn"} aria-pressed={filters.matchOnly} onClick={() => patch({ matchOnly: !filters.matchOnly })}>
                      ✓ HAS ALL SELECTED
                    </button>
                  )}
                </div>
              </div>
              <div className="sp-body">
                <div id={`${uid}-list`} role="listbox" aria-label="Scenes" ref={gridRef}>
                  {flat.length === 0 && (
                    <div className="sp-empty">
                      No scene matches.{" "}
                      {hiddenNote && (
                        <button type="button" className="b4-btn" onClick={() => patch({ showInternal: true })}>
                          SHOW {view.hiddenInternal} MATCHING ARCHIVED / CALIBRATION / NO-TASK-FILE
                        </button>
                      )}{" "}
                      <button type="button" className="b4-btn" onClick={() => patch({ ...NO_FILTERS, showInternal: filters.showInternal })}>CLEAR FILTERS</button>
                    </div>
                  )}
                  {renderGroups.map((g) => (
                    <section key={g.key} className="sp-group">
                      {g.label && <h3 className="sp-group-h">{g.label}</h3>}
                      <div className="sp-grid">
                        {g.entries.map((e) => {
                          const i = indexOf.get(e.id) ?? 0;
                          const cls = ["sp-card", e.id === value ? "sel" : "", i === active ? "act" : "", isInternalScene(e) ? "internal" : ""].join(" ").trim();
                          return (
                            <div key={e.id} id={`${uid}-opt-${e.id}`} role="option" aria-selected={e.id === value} className={cls} onClick={() => choose(e)} onMouseMove={() => i !== active && setActive(i)}>
                              <Thumb entry={e} />
                              <span className="sp-badges">
                                {e.animated && <span className="sp-badge" title="Animated task: judged on video"><AnimatedTaskIcon animated /></span>}
                                {e.deliverable === "glb" && <span className="sp-badge" title="Judged as a game-ready GLB asset">GLB</span>}
                              </span>
                              <span className="sp-title">{e.title}</span>
                              <span className="sp-sub">
                                {plural(e.runs, noun)}
                                {e.category ? ` · ${e.category}` : ""}
                              </span>
                              <span className="sp-tags">
                                {e.id === value && <span className="sp-tag cur">CURRENT</span>}
                                {e.status !== "active" && <span className="sp-tag warn">{STATUS_TEXT[e.status]}</span>}
                                {e.matchup && <span className="sp-tag ok" title={legend ?? undefined}>✓ all selected ran it</span>}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              </div>
              <div className="sp-foot">
                <label className="sp-toggle">
                  <input type="checkbox" checked={filters.showInternal} onChange={(e) => patch({ showInternal: e.target.checked })} />
                  Show archived, calibration and no-task-file scenes{view.internalTotal ? ` (${view.internalTotal})` : ""}
                </label>
                {filtersActive(filters) && (
                  <button type="button" className="b4-btn" onClick={() => patch({ ...NO_FILTERS, showInternal: filters.showInternal })}>CLEAR FILTERS</button>
                )}
                {hiddenNote && filtersActive(filters) && <span className="sp-note">{view.hiddenInternal} more match among the hidden scenes</span>}
                {legend && <span className="sp-legend">✓ = {legend}</span>}
                <span className="sp-keys">type to search · ↑ ↓ ← → move · Enter picks · Esc closes</span>
              </div>
            </div>
          </div>
      )}
    </>
  );
}
