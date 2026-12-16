"use client";
import { useMemo, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import RunSlot, { type SlotArtifacts } from "./RunSlot";
import ViewModeBar, { type ViewMode } from "./ViewModeBar";
import { autoDefaultView, autoResolved, autoUsesSplat, autoUsesVideo, effectiveChoice, type DefaultView, type Deliverable } from "@/lib/autoView";
import { useAutoGroup, type AutoSlotHandle } from "@/lib/useAutoGroup";
import { useViewChoice } from "@/lib/useViewChoice";
import ViewerSyncBar from "./ViewerSyncBar";
import { ViewerSyncProvider } from "./ViewerSyncContext";
import StatTiles from "./StatTiles";
import type { TaskFrameInfo } from "./TaskFrameOverlay";
import type { TaskKind } from "@/lib/taskKinds";
import { ImageModalProvider } from "./ImageModal";
import { compareHref, pickRandomComparison, stepTask, matchupAvailable } from "@/lib/compare";
import type { ClipRunInfo, ClipTaskMeta } from "@/lib/clipData";
import type { ClipFraming } from "@/lib/clipExport";
import type { RunMode } from "@/lib/modes";
import { buildPromptVersionNotice, type PromptBody } from "@/lib/promptVersions";
import PromptVersionNotice from "./PromptVersionNotice";
import ScenePicker from "./ScenePicker";
import { isInternalScene, sortScenes, type SceneEntry } from "@/lib/scenePicker";

const ClipExportDialog = dynamic(() => import("./ClipExportDialog"), { ssr: false });
const ClipAutomation = dynamic(() => import("./ClipAutomation"), { ssr: false });

export type TaskRef = { id: string; title: string; count: number; kinds?: TaskKind[]; references?: string[]; defaultView?: DefaultView; deliverable?: Deliverable };
export type ContestantOption = { slug: string; label: string; runCount: number };
/** A scene the RANDOMIZE button can jump to, with the contestants that ran it. */
export type RandomScene = { task: string; contestants: string[] };

export type SlotRun = {
  id: string;
  round: number;
  artifacts: SlotArtifacts;
  wlt: { w: number; l: number; t: number };
  done: boolean;
  cost: number | null;
  durationS: number | null;
  toolCalls: number | null;
  /** Raw prompt_version recorded in the run's metrics.json; null when it predates the field. */
  promptVersion: string | null;
  mode: RunMode;
};

/** One contestant pinned into a slot: contestant-level standing + its runs. */
export type ContestantSlot = {
  slug: string;
  label: string;
  rank: number | null;
  rating: number | null;
  /** Index into `runs` shown by default (newest run that has artifacts). */
  defaultIndex: number;
  runs: SlotRun[];
};

function Chips({ slot, run }: { slot: ContestantSlot; run: SlotRun }) {
  return (
    <div className="rb-chips">
      <span className="rb-chip">{slot.rank === null ? "unranked" : `#${slot.rank} on the bench`}</span>
      <span className="rb-chip">rating {slot.rating === null ? "—" : slot.rating}</span>
      <span className="rb-chip">
        this run: {run.wlt.w}-{run.wlt.l}-{run.wlt.t}
      </span>
      <span className="rb-chip">done {run.done ? "✓" : "✗"}</span>
    </div>
  );
}

/** Prominent per-side cost / time / tool-calls for the compared run. */
function SlotStats({ run }: { run: SlotRun }) {
  return (
    <StatTiles
      tone="dark"
      stats={[
        { label: "Cost", value: run.cost === null ? "—" : `$${run.cost.toFixed(2)}`, accent: true },
        { label: "Time", value: run.durationS === null ? "—" : `${Math.round(run.durationS)}s` },
        { label: "Tool calls", value: run.toolCalls === null ? "—" : String(run.toolCalls) },
      ]}
    />
  );
}

/** Dropdown of contestants for the pinned task; already-picked slugs are disabled. */
function ContestantPicker({
  value,
  options,
  taken,
  placeholder,
  onPick,
}: {
  value: string;
  options: ContestantOption[];
  taken: Set<string>;
  placeholder: string;
  onPick: (slug: string | null) => void;
}) {
  return (
    <select value={value} onChange={(e) => onPick(e.target.value || null)}>
      <option value="">{placeholder}</option>
      {options.map((o) => (
        <option key={o.slug} value={o.slug} disabled={o.slug !== value && taken.has(o.slug)}>
          {o.label}
          {o.runCount > 1 ? ` (${o.runCount} runs)` : ""}
        </option>
      ))}
    </select>
  );
}

/**
 * One filled contestant slot. The contestant is URL-driven (picking navigates);
 * the round is local state owned by CompareView (the URL pins task + contestants, not
 * the round) so the prompt-version notice can see every slot's chosen run.
 */
function FilledSlot({
  slot,
  runIdx,
  onRunIdx,
  mode,
  options,
  taken,
  onPick,
  onRemove,
  task,
  defaultView,
  autoSplat,
  autoVideo,
  auto,
  pending,
  warmWeb,
}: {
  slot: ContestantSlot;
  /** Selected run index; owned by CompareView so the prompt-version notice sees every slot's run. */
  runIdx: number;
  onRunIdx: (index: number) => void;
  mode: ViewMode;
  options: ContestantOption[];
  taken: Set<string>;
  onPick: (slug: string | null) => void;
  onRemove: () => void;
  task?: TaskFrameInfo;
  defaultView?: DefaultView;
  /** AUTO opens the splat: decided for the whole page (every shown run has a ready one), see lib/autoView. */
  autoSplat?: boolean;
  /** AUTO opens the animation video: decided for the whole page, see lib/autoView autoUsesVideo. */
  autoVideo?: boolean;
  auto?: AutoSlotHandle;
  pending?: boolean;
  warmWeb?: boolean;
}) {
  const run = slot.runs[runIdx] ?? slot.runs[0];

  const banner = (
    <div className="cmp-banner">
      <div className="cmp-sel">
        <ContestantPicker
          value={slot.slug}
          options={options}
          taken={taken}
          placeholder="— pick a contestant —"
          onPick={onPick}
        />
        <button className="b4-btn" onClick={onRemove} aria-label="remove slot">
          ✕
        </button>
      </div>
      <div className="cmp-name">{slot.label}</div>
      {/* Always render the round row so both panels' header blocks are the same
          height and their viewports line up; a single-round slot shows a static,
          disabled selector rather than collapsing the row. */}
      <div className="cmp-rounds">
        <span className="cmp-rounds-lbl">round</span>
        {slot.runs.length > 1 ? (
          <select value={runIdx} onChange={(e) => onRunIdx(Number(e.target.value))}>
            {slot.runs.map((r, i) => (
              <option key={r.id} value={i}>
                r{r.round}
                {i === slot.defaultIndex ? " (latest)" : ""}
              </option>
            ))}
          </select>
        ) : (
          <select value={0} disabled aria-disabled="true">
            <option value={0}>r{slot.runs[0].round} (only)</option>
          </select>
        )}
      </div>
      <SlotStats run={run} />
      <Chips slot={slot} run={run} />
    </div>
  );

  return (
    <RunSlot
      // A new round is new content: remount so the AUTO hero shows again for it.
      key={run.id}
      mode={mode}
      title={`${slot.label} · r${run.round}`}
      artifacts={run.artifacts}
      banner={banner}
      viewKey={slot.slug}
      task={task}
      defaultView={defaultView}
      autoSplat={autoSplat}
      autoVideo={autoVideo}
      auto={auto}
      pending={pending}
      warmWeb={warmWeb}
    />
  );
}

/** An empty slot: just a contestant picker over a placeholder viewport. */
function EmptySlot({
  options,
  taken,
  onPick,
}: {
  options: ContestantOption[];
  taken: Set<string>;
  onPick: (slug: string | null) => void;
}) {
  return (
    <div className="run-slot rs-both">
      <div className="cmp-banner">
        <div className="cmp-sel">
          <ContestantPicker
            value=""
            options={options}
            taken={taken}
            placeholder="— add a contestant —"
            onPick={onPick}
          />
        </div>
      </div>
      <div className="viewer">
        <div className="viewer-msg">pick a contestant to compare</div>
      </div>
    </div>
  );
}

/**
 * Scene-centric comparison: pick a task/scene, then line up 2–4 contestants that
 * ran it, side by side. Fully identified (names + standing), explicitly NOT a
 * voting surface. Task + contestants live in the URL (`?task=&who=`) so a
 * comparison is shareable; the per-slot round is local.
 */
export default function CompareView({
  tasks,
  selectedTask,
  options,
  slots,
  pinnedWho,
  randomPool,
  sceneContestants,
  scenes,
  promptVersions = [],
  promptBreaking = [],
  clipTasks,
  clipIndex,
  clipFraming,
  clipZoom,
  initialViewMode = "auto",
}: {
  tasks: TaskRef[];
  selectedTask: string | null;
  options: ContestantOption[];
  slots: ContestantSlot[];
  /** The URL-pinned selection (excludes the ephemeral auto-filled second slot). */
  pinnedWho: string[];
  randomPool: RandomScene[];
  /** Complete scene → contestant-slugs map, to flag scenes that hold the whole matchup. */
  sceneContestants: Record<string, string[]>;
  /** Picker entries (previews, category, status); without them the picker lists `tasks` as plain cards. */
  scenes?: SceneEntry[];
  /** Every known prompt version (archived + current) of the selected scene, for the version notice. */
  promptVersions?: PromptBody[];
  /** Versions of the selected scene judged BREAKING (prompt_breaking); empty when none. */
  promptBreaking?: string[];
  clipTasks: ClipTaskMeta[];
  clipIndex: ClipRunInfo[];
  /** Framing for exported clips; see ClipFraming. Defaults to subject-aware. */
  clipFraming?: ClipFraming;
  /** Initial close-up magnification the export dialog opens on. */
  clipZoom?: number;
  initialViewMode?: ViewMode;
}) {
  const router = useRouter();
  const [mode, setMode, modeResolved] = useViewChoice({ initial: initialViewMode, syncUrl: true, resetKey: `${selectedTask}|${slots.map((s) => s.slug).join(",")}` });
  const [clipOpen, setClipOpen] = useState(false);
  const [warmWeb, setWarmWeb] = useState(false);
  // Selected round per scene+contestant; lifted so the prompt-version notice can see it.
  const [pickedRuns, setPickedRuns] = useState<Record<string, number>>({});
  const runIndexFor = (slot: ContestantSlot) => pickedRuns[`${selectedTask}:${slot.slug}`] ?? slot.defaultIndex;
  const promptNotice = useMemo(
    () =>
      buildPromptVersionNotice(
        slots.map((slot) => {
          const run = slot.runs[pickedRuns[`${selectedTask}:${slot.slug}`] ?? slot.defaultIndex] ?? slot.runs[0];
          return { label: `${slot.label} · r${run.round}`, recorded: run.promptVersion, mode: run.mode };
        }),
        promptVersions,
        promptBreaking,
      ),
    [slots, pickedRuns, selectedTask, promptVersions, promptBreaking],
  );

  // Offer SPLAT when any shown contestant has a run with one; a slot without it keeps showing its 3D scene.
  const splatAvailable = slots.some((s) => s.runs.some((r) => !!r.artifacts.splatSrc));
  const who = slots.map((s) => s.slug);
  const taken = new Set(who);
  // The clip exporter needs exactly two models — the first two filled slots
  // (both carry an ok run for the selected scene). Fewer than two ⇒ disabled.
  const clipModels =
    slots.length >= 2
      ? ([
          { slug: slots[0].slug, label: slots[0].label },
          { slug: slots[1].slug, label: slots[1].label },
        ] as [{ slug: string; label: string }, { slug: string; label: string }])
      : null;

  // Switch scenes while keeping the current matchup: carry the URL-pinned models
  // (NOT slots-derived `who`, which includes the ephemeral auto-filled second) so
  // an auto-fill companion re-rolls per scene instead of getting pinned. The
  // server drops any pinned slug that didn't run the new scene, so this is safe.
  // A view choice belongs to the scene + lineup it was made on (useViewChoice resets to AUTO for a new one), so a link to a different
  // scene or lineup must not carry the old ?view=, or a reload would reopen the old view. Only a link back to the same subject keeps it.
  const viewParam = mode === "auto" ? null : mode;
  const viewFor = (task: string | null, lineup: readonly string[]) => (task === selectedTask && lineup.join(",") === who.join(",") ? viewParam : null);
  const switchScene = (id: string) => {
    if (id && id !== selectedTask) router.replace(compareHref(id, pinnedWho, viewFor(id, pinnedWho)));
  };
  const pickerScenes = useMemo<SceneEntry[]>(() => {
    const base: SceneEntry[] =
      scenes ??
      tasks.map((t) => ({ id: t.id, title: t.title, category: "", runs: t.count, status: "active", animated: false, deliverable: t.deliverable ?? "scene", thumb: null, lqip: null, newest: "" }));
    return base.map((s) => ({ ...s, matchup: pinnedWho.length > 0 ? matchupAvailable(sceneContestants[s.id], pinnedWho) : undefined }));
  }, [scenes, tasks, pinnedWho, sceneContestants]);
  // PREV / NEXT walk the scenes a visitor browses (internal ones only when they are already on one), in the picker's default MOST RUNS order (runs desc, then id), whatever order the server listed them in.
  const taskIds = sortScenes(pickerScenes.filter((s) => !isInternalScene(s) || s.id === selectedTask), "runs").map((s) => s.id);
  const stepScene = (dir: -1 | 1) => {
    const next = stepTask(taskIds, selectedTask, dir);
    if (next) switchScene(next);
  };

  // Shuffle the whole comparison: a random scene plus two distinct models that
  // ran it. Navigates like any picker; the second slot is explicit here (both
  // are in the URL), so it isn't re-rolled by the single-slot auto-fill.
  const canRandomize = randomPool.length > 0;
  const randomize = () => {
    const pick = pickRandomComparison(randomPool);
    if (pick) router.replace(compareHref(pick.task, pick.who, viewFor(pick.task, pick.who)));
  };

  // Replace/append/remove the contestant at slot `i`, then canonicalize the URL.
  const setSlot = (i: number, slug: string | null) => {
    // A removed or replaced contestant forgets its picked round, so re-adding it starts at the default.
    const leaving = who[i];
    if (leaving && leaving !== slug) {
      setPickedRuns((prev) => {
        const { [`${selectedTask}:${leaving}`]: _dropped, ...rest } = prev;
        return rest;
      });
    }
    const next = who.slice();
    if (slug === null) next.splice(i, 1);
    else if (i >= next.length) next.push(slug);
    else next[i] = slug;
    const lineup = next.filter(Boolean);
    router.replace(compareHref(selectedTask, lineup, viewFor(selectedTask, lineup)));
  };

  // Always show at least two slots, and one trailing empty picker until the
  // four-slot ceiling — that trailing picker IS the "add a contestant" control.
  const slotCount = Math.max(2, Math.min(4, who.length + 1));

  // One AUTO group per scene + lineup: every pane crossfades to 3D together once all are ready.
  const slotAuto = useAutoGroup(who, String(selectedTask));
  const selectedRef = selectedTask ? tasks.find((t) => t.id === selectedTask) : undefined;
  // AUTO opens the splat for a scene task when every shown run has a ready one, else the GLB / hero as before.
  const shownRuns = slots.map((s) => s.runs[runIndexFor(s)] ?? s.runs[0]).filter(Boolean);
  const autoSplat = autoUsesSplat(selectedRef?.deliverable ?? "scene", shownRuns.map((r) => r.artifacts));
  const autoVideo = autoUsesVideo(shownRuns.map((r) => r.artifacts));
  const openView = autoDefaultView(selectedRef?.deliverable ?? "scene", selectedRef?.defaultView ?? "3d");
  const autoLabel = autoResolved(autoSplat, openView, shownRuns.every((r) => !!r.artifacts.glbSrc), autoVideo);
  const frameTask: TaskFrameInfo | undefined = selectedRef
    ? { kinds: selectedRef.kinds ?? [], references: selectedRef.references ?? [] }
    : undefined;
  const taskPicker = (
    <div className="b4-bw">
      <div className="b4-panel">
        <div className="cmp-scene-hd">
          <span className="ph">Scene</span>
          {canRandomize && (
            <button className="b4-btn cmp-rand" onClick={randomize} title="Random scene + two random models">
              &#9860; RANDOMIZE
            </button>
          )}
          <button
            className="b4-btn cmp-clip"
            onClick={() => {
              // The exporter reads the live GLB viewers' camera; a splat view mounts none, so go to 3D first.
              if (effectiveChoice(mode, splatAvailable) === "splat" || (mode === "auto" && autoSplat)) setMode("3d");
              setClipOpen(true);
            }}
            disabled={!clipModels}
            title={clipModels ? "Export branded comparison images or clips" : "Fill two contestant slots to export a comparison"}
          >
            &#9658; EXPORT COMPARISON
          </button>
        </div>
        <div className="b4-row cmp-scene-row">
          <button
            className="b4-btn cmp-step"
            onClick={() => stepScene(-1)}
            disabled={tasks.length < 2}
            aria-label="previous scene"
            title="Previous scene"
          >
            &#9664; PREV
          </button>
          <ScenePicker
            scenes={pickerScenes}
            value={selectedTask}
            onSelect={switchScene}
            matchLegend={pinnedWho.length > 0 ? "every selected model ran this scene" : null}
            ariaLabel="Scene"
          />
          <button
            className="b4-btn cmp-step"
            onClick={() => stepScene(1)}
            disabled={tasks.length < 2}
            aria-label="next scene"
            title="Next scene"
          >
            NEXT &#9654;
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <ImageModalProvider>
    <ViewerSyncProvider>
      {/* Dev-only scriptable handle for tools/clip-pipeline — see ClipAutomation. */}
      {process.env.NODE_ENV !== "production" && <ClipAutomation clipTasks={clipTasks} clipIndex={clipIndex} />}
    <div className="arena-col">
      {clipOpen && clipModels && (
        <ClipExportDialog
          models={clipModels}
          currentTask={selectedTask}
          clipTasks={clipTasks}
          clipIndex={clipIndex}
          framing={clipFraming}
          initialZoom={clipZoom}
          onClose={() => setClipOpen(false)}
        />
      )}
      {taskPicker}
      {!selectedTask ? (
        <div className="cmp-empty">pick a scene above to compare the contestants that built it</div>
      ) : (
        <>
          <div className="cmp-viewbars">
            <ViewModeBar value={effectiveChoice(mode, splatAvailable)} onChange={setMode} onIntent={() => setWarmWeb(true)} splatAvailable={splatAvailable} autoResolved={autoLabel} />
            <ViewerSyncBar />
          </div>
          {promptNotice && <PromptVersionNotice notice={promptNotice} />}
          <div className="arena cmp-arena">
            {Array.from({ length: slotCount }, (_, i) => {
              const slot = slots[i];
              if (slot) {
                return (
                  // Key on scene + slug so a contestant shared by two scenes
                  // remounts on a scene hop, resetting the local round index
                  // instead of carrying the old scene's index into new runs.
                  <FilledSlot
                    key={`${selectedTask}:${slot.slug}`}
                    slot={slot}
                    runIdx={runIndexFor(slot)}
                    onRunIdx={(index) => setPickedRuns((prev) => ({ ...prev, [`${selectedTask}:${slot.slug}`]: index }))}
                    mode={mode}
                    options={options}
                    taken={taken}
                    onPick={(slug) => setSlot(i, slug)}
                    onRemove={() => setSlot(i, null)}
                    task={frameTask}
                    defaultView={openView}
                    autoSplat={autoSplat}
                    autoVideo={autoVideo}
                    auto={slotAuto(slot.slug)}
                    pending={!modeResolved}
                    warmWeb={warmWeb}
                  />
                );
              }
              return (
                <EmptySlot
                  key={`empty-${i}`}
                  options={options}
                  taken={taken}
                  onPick={(slug) => setSlot(i, slug)}
                />
              );
            })}
          </div>
          <div className="cmp-footer">
            <span>browsing comparison — votes only count in the blind booth</span>
            <Link className="b4-btn" href="/vote">
              GO TO BLIND BOOTH &rarr;
            </Link>
          </div>
        </>
      )}
    </div>
    </ViewerSyncProvider>
    </ImageModalProvider>
  );
}
