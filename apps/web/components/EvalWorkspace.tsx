"use client";

import { FormEvent, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { startPoll } from "@/lib/poll";
import type { Deliverable } from "@/lib/autoView";
import { preferredSceneSource } from "@/lib/sceneSource";
import { MAX_PROCESS_PER_CLICK, SPLAT_CHECKING_REASON, countTaskKinds, isSeeding, splatBadge, splatMakeState, summarizeSplats, taskOutputLabels, type SplatBucket, type SplatMakeState, type SplatRunJob, type SplatRunRow } from "@/lib/splatReleaseShared";
import { AnimatedTasksContext, TaskAnimIcon, VideoTasksContext } from "./animatedTasksContext";
import { AnimateButton, AnimateReason, AnimatedBadge, AnimatedFrom, AnimatedVersionsList, SourceCard, type AnimateApi } from "./AnimateRun";
import { pruneBlockedVariants, sourceHolders, sourceRunnerIds, variantPairBlock, type VariantPairContext } from "@/lib/variantCells";
import { animateByTarget, animateConfirmText, animateRequestBody, animatedVersionsBySource, animateState, type AnimateItem, type AnimateState } from "@/lib/animateRuns";
import { matrixCellsFromUnified } from "@/lib/matrixFromUnified";
import type { UnifiedRun } from "@/lib/runsUnified";
import { DEV_WRITE_HEADERS } from "@/lib/devWriteHeader";
import {
  activePairKeys,
  allState,
  fleetFromListings,
  queueReadPath,
  type UnifiedListing,
  contestantWriteTarget,
  apiError,
  applyEffortToSlug,
  effortSelectOptions,
  pricePerMtok,
  runsByContestant,
  cellHistory,
  cellsForMode,
  currentSuccessful,
  evalTaskDeliverable,
  columnState,
  doneCostByPair,
  groupByContestant,
  matrixByPair,
  mergeFleetRuns,
  pairKey,
  parsePairKey,
  proxyArtifact,
  jobRunnerFor,
  homeJobRunner,
  hitLimit,
  isLoopback,
  limitInfo,
  resumeTarget,
  unfinishableReason,
  rowState,
  runnerPath,
  selectionCounts,
  togglePair,
  emptyScope,
  scopeActive,
  scopedModels,
  scopedTasks,
  toggleScopeModel,
  toggleScopeTask,
  scopedSetColumn,
  scopedSetRow,
  scopedAllKeys,
  scopedUnrunSelection,
  emptyTaskFilter,
  taskFilterActive,
  filterTasks,
  toggleFilterDifficulty,
  toggleFilterRigidity,
  toggleFilterCategory,
  toggleShowRetired,
  toggleShowVariants,
  taskCategories,
  taskSupportsMode,
  type Contestant,
  type TaskFilter,
  type EvalTask,
  type ModelOption,
  type QueueJob,
  type QueueState,
  type QueueProgress,
  type RunMatrixCell,
  type FleetRun,
  type RunSummary,
  type Scope,
  type TriState,
  type SystemPromptSummary,
  spendByProvider,
  mergeKeySlots,
  type KeySlotsByRoute,
  type KeySpend,
  type RunKeySlot,
} from "@/lib/evalWorkspace";
import { activeKeysFromSettings, blockedRoutesByRunner, contestantBlocks, extraSpendRuns, extraSpendTotals, fleetMonthTotals, mergeExtraSpend, type ExtraSpend, type ExtraSpendRow, type FleetSpendPush, type KeyAllowance } from "@/lib/spendAllowance";
import { isRunMode, MODE_LABELS, RUN_MODES, type RunMode } from "@/lib/modes";
import {
  buildSpendHistory,
  estimateSelection,
  formatEstUsd,
  tokenPriceFromOption,
} from "@/lib/spendEstimate";
import RunSlotStage from "./RunSlotStage";
import { rowSplatFacts } from "@/lib/artifacts";
import SplatFidelity from "./SplatFidelity";
import SplatShare from "./SplatShare";
import { videoDownloads } from "@/lib/runDownloads";
import VideoDownloadLinks from "./VideoDownloadLinks";
import RunActionGroup from "./RunActionGroup";
import Splat4d from "./Splat4d";
import { readRunRepair, repairedAssetUrl } from "@/lib/runRepair";
import RunnerConnectionPanel from "./RunnerConnectionPanel";
import LocalConsoleStaleNotice from "./LocalConsoleStaleNotice";
import type { SlotArtifacts } from "./RunSlot";
import styles from "./EvalWorkspace.module.css";
import { RunsPanel } from "./RunsPanel";
import type { FleetStatus } from "@/lib/contentSyncTypes";
import { QuietHoursPanel } from "./QuietHoursPanel";
import { SplatBackfillPanel, type BackfillRunner } from "./SplatBackfillPanel";
import { SPLAT_JOB_MINUTES, fmtHours } from "@/lib/splatBackfill";
import { RunnerFleetStrip } from "./RunnerFleetStrip";
import { SyncStrip } from "./SyncStrip";
import RouteBadge from "./RouteBadge";
import RunnerChip from "./RunnerChip";
import OutOfTimeRuns from "./OutOfTimeRuns";
import TaskName from "./TaskName";
import { taskTitleFor } from "@/lib/taskVariants";
import { describeJob } from "@/lib/queueJobInfo";
import { PROVIDER_ROUTES } from "@/lib/providerRoutes";
import {
  batchDoneSince,
  batchProgress,
  buildDurationHistory,
  estimateDurationS,
  formatEta,
  moveJob,
  movableJobs,
  planMoves,
  planSpread,
  queueBacklogS,
  splitPairs,
  type Move,
  type BatchProgress,
  type DistributedBatch,
  type MoveApi,
  type RebalanceQueue,
  type SplitTarget,
} from "@/lib/batchDistribute";
import {
  ALL_RUNNERS,
  labelForKey,
  matchesRunner,
  ranOnKey,
  runnerFilterOptions,
  runnerKey,
  runnerLabel,
  isLoopbackUrl,
  type RegistryRunner,
} from "@/lib/runnerMark";

type Tab = "run" | "queue" | "models" | "results" | "runs";

type NoticeTone = "ok" | "error";
type Notice = { text: string; tone: NoticeTone; at: number };
/** Success notices clear after this long; errors wait for the operator. */
const NOTICE_OK_MS = 12_000;

/** One runner's queue as last read; null state + error = unreachable. */
type RunnerQueue = { state: QueueState | null; error: string | null; misses?: number };
/** A runner is called unreachable only after this many missed reads in a row; before that the last answer stays
 *  on screen marked as late. One slow read is usually this dev server recompiling or the PC short on memory
 *  (both runners then "fail" together), not the runner going away. */
const QUEUE_MISSES_BEFORE_DOWN = 3;

/** Per-runner reads stop waiting after this: a dead runner must never hold the page. */
const QUEUE_TIMEOUT_MS = 6_000;
/** Listing runs through the hub takes ~7 s; past this a runner counts as unreachable. */
const LIST_TIMEOUT_MS = 20_000;
type RunDetail = {
  run_id: string;
  published: boolean;
  /** Registered runner the run was opened from (ALL RUNNERS); "" = the active runner. */
  runner_id?: string;
  metrics: Record<string, unknown>;
  artifacts: {
    hero: string | null;
    turntable: string[];
    glb: string | null;
    glb_preview?: string | null;
    video: string | null;
    orbit_video?: string | null;
    video_mp4?: string | null;
    orbit_video_mp4?: string | null;
  };
};

async function request<T>(path: string, init?: RequestInit, runnerId?: string | null): Promise<T> {
  const response = await fetch(runnerPath(path, runnerId), { cache: "no-store", ...init });
  let body: unknown = null;
  const type = response.headers.get("content-type") || "";
  if (type.includes("json")) body = await response.json();
  if (!response.ok) throw new Error(apiError(body, `Request failed (${response.status})`));
  return body as T;
}

/**
 * Every registered runner's runs, one card per run_id (mergeFleetRuns), listed in
 * parallel. Each runner's listing lands on its own through onUpdate, so a slow or
 * dead runner never holds back the others; a dead one is reported, never fatal.
 */
async function loadFleetRuns(
  runners: RegistryRunner[],
  onUpdate?: (runs: FleetRun[], down: string[]) => void,
): Promise<{ runs: FleetRun[]; down: string[] }> {
  const listings = new Map<string, { id: string; name: string; url: string; runs: RunSummary[] }>();
  const down: string[] = [];
  const merged = () => mergeFleetRuns([...listings.values()]);
  await Promise.all(runners.map(async (runner) => {
    try {
      const listed = await request<RunSummary[]>("api/runs", { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) }, runner.id);
      listings.set(runner.id, { ...runner, runs: listed });
    } catch {
      down.push(runnerLabel(runner));
    }
    onUpdate?.(merged(), [...down]);
  }));
  return { runs: merged(), down };
}

/**
 * Archived and deleted runs the runners no longer list but that were billed (each console's GET api/spend/extra),
 * minus any run still listed. A runner too old to have the endpoint, or unreachable, adds nothing.
 */
async function loadSpendExtra(runners: RegistryRunner[], listed: FleetRun[]): Promise<ExtraSpend[]> {
  const answers = await Promise.all(runners.map(async (runner) => {
    try { return await request<{ archived?: ExtraSpendRow[]; deleted?: ExtraSpendRow[] }>("api/spend/extra", { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) }, runner.id); }
    catch { return null; }
  }));
  return mergeExtraSpend(listed.map((run) => run.run_id), answers);
}

/** Every registered runner's named provider keys (names + allowances only), merged for the spend panel, and the key each runner bills now. */
async function loadFleetKeySlots(): Promise<{ slots: KeySlotsByRoute; active: Record<string, Record<string, RunKeySlot | null>> }> {
  const response = await fetch("/api/dev/runner-connection", { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not load the runner list (${response.status}).`);
  const { runners } = await response.json() as { runners: { id: string }[] };
  const listed = await Promise.all(runners.map(async (runner) => {
    // Runners that predate key slots answer 404: they simply add no named keys.
    try { return await request<{ routes: Record<string, { active?: string | null; slots: KeySlotsByRoute[string] }> }>("api/settings/keys", { signal: AbortSignal.timeout(30000) }, runner.id); }
    catch { return null; }
  }));
  const active: Record<string, Record<string, RunKeySlot | null>> = {};
  runners.forEach((runner, index) => { if (listed[index]) active[runner.id] = activeKeysFromSettings(listed[index]); });
  return { slots: mergeKeySlots(listed), active };
}

type ContentSyncResult = { synced: boolean; hash: string; files: number; runner: string };

/** Make a runner's tasks/ + contestants.yaml match this PC's (default: the active runner). */
async function syncContent(runnerId?: string | null): Promise<ContentSyncResult> {
  const query = runnerId ? `?bench_runner=${encodeURIComponent(runnerId)}` : "";
  const response = await fetch(`/api/dev/runner-content-sync${query}`, { method: "POST", headers: DEV_WRITE_HEADERS, cache: "no-store" });
  let body: unknown = null;
  if ((response.headers.get("content-type") || "").includes("json")) body = await response.json();
  if (!response.ok) throw new Error(apiError(body, `Content sync failed (${response.status})`));
  return body as ContentSyncResult;
}

/** "List from <runner>; content <state>" for the Models header, from the fleet strip's status. */
function modelsListSource(fleet: FleetStatus | null, activeId: string | null): string | null {
  if (!fleet || !activeId) return null;
  const runner = fleet.runners.find((r) => r.id === activeId);
  if (!runner) return null;
  return `List from ${runner.name}; content ${runner.content.state.replace("_", " ")}.`;
}

async function runnerRegistry(): Promise<{ runners: { id: string; url: string; name?: string }[]; active_id: string | null }> {
  const response = await fetch("/api/dev/runner-connection", { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not load the runner list (${response.status}).`);
  return response.json();
}

function fmtCost(value: number | null) {
  return value == null ? "—" : `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

function fmtElapsed(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const remainder = whole % 60;
  return minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

function displayMode(value: unknown): string {
  return isRunMode(value) ? MODE_LABELS[value] : MODE_LABELS.full;
}

function runRep(run: RunSummary): number | null {
  if (typeof run.rep === "number" && Number.isInteger(run.rep)) return run.rep;
  const match = /__r(\d+)__/.exec(run.run_id);
  return match ? Number(match[1]) : null;
}


/** Distributed batches live in this browser, so the batch view and auto-rebalance survive a reload. */
const BATCHES_KEY = "evalLab.distributedBatches";
const AUTO_REBALANCE_KEY = "evalLab.autoRebalance";
/** Where MAKE SPLAT sends runs held by this PC (a runner id, or "local"). */
const SPLAT_ON_KEY = "evalLab.splatOn";
/** Opt-in: also balance evals that were queued the ordinary way, not only distributed batches. */
const AUTO_BALANCE_ALL_KEY = "evalLab.autoBalanceAll";
/** How often auto-rebalance looks for an idle runner while the page is open. */
const REBALANCE_EVERY_MS = 20_000;

function readBatches(): DistributedBatch[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(BATCHES_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((b) => b && typeof b.id === "string" && b.assigned) : [];
  } catch { return []; }
}

function writeBatches(batches: DistributedBatch[]) {
  try { window.localStorage.setItem(BATCHES_KEY, JSON.stringify(batches.slice(-5))); } catch { /* private mode: the batch view lasts this page only */ }
}

/** Provider routes whose key a runner has, from its health; null when it can't be read. */
async function runnerRoutes(runnerId: string): Promise<Set<string> | null> {
  try {
    const health = await request<Record<string, unknown>>("api/health", { signal: AbortSignal.timeout(15_000) }, runnerId);
    return new Set(PROVIDER_ROUTES.map((info) => info.route).filter((route) => health[`${route}_key_configured`] === true));
  } catch { return null; }
}

/** One answer per queue removal: removed, gone (not waiting there any more), or a throw (no answer). */
async function removePendingStrict(runnerId: string, jobId: string): Promise<"removed" | "gone"> {
  const response = await fetch(runnerPath(`api/queue/pending/${encodeURIComponent(jobId)}`, runnerId), { method: "DELETE", cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (response.ok) return "removed";
  if (response.status === 404 || response.status === 409) return "gone";
  throw new Error(`queue answered ${response.status}`);
}

const moveApi: MoveApi = {
  enqueue: async (runnerId, job) => (await request<{ id: string }>("api/runs", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ task: job.task, contestant: job.contestant, mode: job.mode || "full" }),
    signal: AbortSignal.timeout(15_000),
  }, runnerId)).id,
  removePending: removePendingStrict,
  isPending: async (runnerId, jobId) => (await request<QueueState>(queueReadPath(), { signal: AbortSignal.timeout(15_000) }, runnerId)).pending.some((job) => job.id === jobId),
};

export default function EvalWorkspace({ animatedTaskIds = [], videoTaskIds }: { animatedTaskIds?: string[]; videoTaskIds?: string[] } = {}) {
  const animatedTasks = useMemo(() => new Set(animatedTaskIds), [animatedTaskIds]);
  // Which tasks are judged on a video, from the same rule as the vote pool; absent (older callers) falls back to the animated set.
  const videoTasks = useMemo(() => new Set(videoTaskIds ?? animatedTaskIds), [videoTaskIds, animatedTaskIds]);
  const [tab, setTab] = useState<Tab>("run");
  const [tasks, setTasks] = useState<EvalTask[]>([]);
  const [contestants, setContestants] = useState<Contestant[]>([]);
  /** Every run across this PC and all runners (runs-unified); the matrix counts the filtered slice. */
  const [unified, setUnified] = useState<UnifiedRun[] | null>(null);
  /** Fallback when the fleet view can't load: the active runner's own matrix, unfiltered. */
  const [activeCells, setActiveCells] = useState<RunMatrixCell[]>([]);
  /** Each registered runner's queue, keyed by registry id. */
  const [queues, setQueues] = useState<Record<string, RunnerQueue>>({});
  /** Every runner's runs, one card per run. Spend totals all of them; RESULTS shows the filtered slice. */
  const [allRuns, setAllRuns] = useState<FleetRun[]>([]);
  // Spend is per provider account, so the spend panel always totals every
  // runner, whichever runner is filtered. null until the first listing lands.
  const [spendRuns, setSpendRuns] = useState<FleetRun[] | null>(null);
  /** Billed work no runner lists any more (archived runs, deleted runs from each spend ledger), one per run_id. */
  const [spendExtra, setSpendExtra] = useState<ExtraSpend[]>([]);
  const spendAll = useMemo(() => (spendRuns ? [...spendRuns, ...extraSpendRuns(spendExtra)] : null), [spendRuns, spendExtra]);
  /** Named keys per route across runners: each key's allowance for the spend panel. */
  const [keySlots, setKeySlots] = useState<KeySlotsByRoute>({});
  /** runner id -> route -> the key that runner's new runs bill (null = its default key); absent until read. */
  const [runnerKeys, setRunnerKeys] = useState<Record<string, Record<string, RunKeySlot | null>>>({});
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<RunMode>("full");
  const [scope, setScope] = useState<Scope>(emptyScope);
  const [taskFilter, setTaskFilter] = useState<TaskFilter>(emptyTaskFilter);
  const [skipCompleted, setSkipCompleted] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [offline, setOffline] = useState<string | null>(null);
  const [notice, setNoticeState] = useState<Notice | null>(null);
  /** Every action reports here; errors stay until dismissed, the rest clear themselves. */
  const setNotice = useCallback((text: string | null, tone: NoticeTone = "ok") => {
    setNoticeState(text ? { text, tone, at: Date.now() } : null);
  }, []);
  const fail = useCallback((error: unknown, fallback: string) => {
    setNotice(error instanceof Error ? error.message : fallback, "error");
  }, [setNotice]);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [finishingIds, setFinishingIds] = useState<ReadonlySet<string>>(new Set());
  const [catalog, setCatalog] = useState<Map<string, ModelOption>>(new Map());
  const [systemPrompt, setSystemPrompt] = useState<SystemPromptSummary | null>(null);
  /** The page-wide RUNNER filter: "all", "local", or a remote runner's registry id. */
  const [runnerFilter, setRunnerFilter] = useState<string>(ALL_RUNNERS);
  /** Registered runners; one stand-in for the active runner when the registry can't be read. */
  const [registry, setRegistry] = useState<RegistryRunner[]>([]);
  const [fleetNotice, setFleetNotice] = useState<string | null>(null);
  const [fleet, setFleet] = useState<FleetStatus | null>(null);
  const [activeRunnerId, setActiveRunnerId] = useState<string | null>(null);
  /** Where a launch goes; named next to QUEUE so the target is never a guess. */
  const [activeRunnerName, setActiveRunnerName] = useState<string | null>(null);
  /** Runners a launch goes to; one = today's single-runner launch, two or more = distributed. */
  const [targets, setTargets] = useState<string[]>([]);
  const [batches, setBatches] = useState<DistributedBatch[]>([]);
  const [autoRebalance, setAutoRebalance] = useState(true);
  const [rebalanceNote, setRebalanceNote] = useState<string | null>(null);
  const [rebalancing, setRebalancing] = useState(false);
  const [autoBalanceAll, setAutoBalanceAll] = useState(false);
  /** Provider routes per runner, read when a spread or move needs them (null = could not be read). */
  const [routesById, setRoutesById] = useState<Record<string, Set<string> | null>>({});
  const [moving, setMoving] = useState(false);
  /** Runners whose runs could not be listed: named, never silently dropped. */
  const [listDown, setListDown] = useState<string[]>([]);
  /** Guards against a slow response overwriting a newer one. */
  const refreshGeneration = useRef(0);
  const registryRef = useRef<RegistryRunner[]>([]);
  const activeRunnerNameRef = useRef<string | null>(null);
  activeRunnerNameRef.current = activeRunnerName;

  /** Read the registry; a stand-in for "the active runner" keeps the page working without one. */
  const loadRegistry = useCallback(async (): Promise<RegistryRunner[]> => {
    try {
      const r = await runnerRegistry();
      const id = typeof r?.active_id === "string" ? r.active_id : null;
      setActiveRunnerId(id);
      const entry = id ? r.runners?.find((runner) => runner.id === id) : undefined;
      setActiveRunnerName(entry ? entry.name || entry.url : null);
      const list = (r.runners ?? []).map((runner) => ({ id: runner.id, name: runner.name || runner.url, url: runner.url }));
      if (list.length) return list;
    } catch { /* fall through to the stand-in */ }
    return [{ id: "", name: "Active runner", url: "" }];
  }, []);

  /** Runners whose RECENT list is expanded (SHOW ALL): their reads carry every finished job. */
  const fullDoneRef = useRef(new Set<string>());
  /** Per runner, the start of the batches shown in QUEUES: their finished jobs stay in every read. */
  const batchSinceRef = useRef<Record<string, string>>({});
  /** Each runner's queue, read in parallel; each lands as soon as it answers. */
  const loadQueues = useCallback(async (runners: RegistryRunner[] = registryRef.current) => {
    await Promise.all(runners.map(async (runner) => {
      let next: RunnerQueue;
      try {
        const path = fullDoneRef.current.has(runner.id) ? queueReadPath({ full: true }) : queueReadPath({ recent: RECENT_SHOWN, doneSince: batchSinceRef.current[runner.id] });
        next = { state: await request<QueueState>(path, { signal: AbortSignal.timeout(QUEUE_TIMEOUT_MS) }, runner.id), error: null };
      } catch (error) {
        next = { state: null, error: error instanceof Error && error.name !== "TimeoutError" ? error.message : `no answer in ${QUEUE_TIMEOUT_MS / 1000} s` };
      }
      setQueues((current) => {
        const prev = current[runner.id];
        if (next.state || !prev?.state) return { ...current, [runner.id]: next.state ? next : { ...next, misses: (prev?.misses ?? 0) + 1 } };
        const misses = (prev.misses ?? 0) + 1;
        // keep the last answer through a brief stall; only a run of misses hides the jobs
        return { ...current, [runner.id]: misses >= QUEUE_MISSES_BEFORE_DOWN ? { state: null, error: next.error, misses } : { state: prev.state, error: next.error, misses } };
      });
    }));
  }, []);

  /** SHOW ALL / SHOW LATEST on a runner's RECENT list: switch its reads and fetch the list now. */
  const showAllRecent = useCallback((group: { runner: RegistryRunner }, on: boolean) => {
    if (on) fullDoneRef.current.add(group.runner.id);
    else fullDoneRef.current.delete(group.runner.id);
    if (on) void loadQueues(registryRef.current.filter((runner) => runner.id === group.runner.id));
  }, [loadQueues]);

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    const current = () => generation === refreshGeneration.current;
    const runners = await loadRegistry();
    if (!current()) return;
    registryRef.current = runners;
    setRegistry(runners);
    // Each piece lands on its own, as soon as it arrives: a dead or hung runner
    // (the hub can report a powered-off runner online) must not hold back the
    // models, queues or this PC's library while another listing times out.
    const land = <T,>(promise: Promise<T>, apply: (value: T) => void): Promise<T> => {
      promise.then((value) => { if (current()) apply(value); }, () => { /* reported below */ });
      return promise;
    };
    void loadQueues(runners);
    // The all-runners pass below waits for the slowest runner (a hub round trip, up to LIST_TIMEOUT_MS), so
    // the dev PC's own console, a loopback call, is listed on its own at once: its cards, OUT OF TIME markers
    // and FINISH buttons show without waiting for the fleet. The fleet answer replaces this partial view
    // when it lands, and an early answer that arrives after it is dropped.
    let fleetLanded = false;
    const localRunners = runners.filter((runner) => isLoopback(runner.url));
    if (localRunners.length) {
      void loadFleetRuns(localRunners, (runs) => {
        if (!current() || fleetLanded) return;
        setAllRuns(runs);
      });
    }
    const landFleetRuns = (runs: FleetRun[], down: string[]) => {
      if (!current()) return;
      fleetLanded = true;
      setAllRuns(runs);
      setSpendRuns(runs);
      setListDown(down);
      void loadSpendExtra(runners, runs).then((extras) => { if (current()) setSpendExtra(extras); });
    };
    // One server pass answers both the matrix counts (every run anywhere) and the RESULTS cards
    // (each runner's own listing): listing every runner again from here doubled the hub round
    // trips. If that view is unavailable, each runner is listed directly and the matrix falls
    // back to the active runner's own.
    void fetch("/api/dev/runs-unified?source=all&autopull=0&listings=1", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`fleet view ${response.status}`);
        return await response.json() as { runs: UnifiedRun[]; runnerStatus: { name: string; reachable: boolean }[]; listings?: UnifiedListing[] };
      })
      .then((body) => {
        if (!current()) return;
        if (!Array.isArray(body?.runs)) throw new Error("fleet view returned no runs");
        const down = (body.runnerStatus ?? []).filter((entry) => !entry.reachable).map((entry) => entry.name);
        setFleetNotice(down.length ? `Unreachable: ${down.join(", ")} — their runs are missing from the counts.` : null);
        setUnified(body.runs);
        if (Array.isArray(body.listings)) {
          const fleet = fleetFromListings(body.listings, runners);
          landFleetRuns(fleet.runs, fleet.down);
        } else void loadFleetRuns(runners, landFleetRuns);
      })
      .catch(async () => {
        if (!current()) return;
        void loadFleetRuns(runners, landFleetRuns);
        try {
          const cells = (await request<{ cells: RunMatrixCell[] }>("api/run-matrix")).cells;
          if (!current()) return;
          setUnified(null);
          setActiveCells(cells);
          setFleetNotice(`Counts come from ${activeRunnerNameRef.current ?? "the active runner"} only: the all-runners view could not load.`);
        } catch { /* the offline banner names the failure */ }
      });
    const [taskList, contestantList, nextSystemPrompt] = await Promise.allSettled([
      land(request<EvalTask[]>("api/tasks"), setTasks),
      land(request<Contestant[]>("api/contestants"), setContestants),
      land(request<SystemPromptSummary>("api/system-prompt"), setSystemPrompt),
    ]);
    let nextTasks = taskList;
    let nextContestants = contestantList;
    if (nextTasks.status === "rejected" || nextContestants.status === "rejected") {
      // tasks/ + contestants.yaml live on this PC, so the local console can stand in.
      try {
        const { runners: listed, active_id } = await runnerRegistry();
        const local = contestantWriteTarget(listed, active_id).writeTo;
        if (local && local !== active_id) {
          [nextTasks, nextContestants] = await Promise.allSettled([
            nextTasks.status === "fulfilled" ? Promise.resolve(nextTasks.value) : request<EvalTask[]>("api/tasks", undefined, local),
            nextContestants.status === "fulfilled" ? Promise.resolve(nextContestants.value) : request<Contestant[]>("api/contestants", undefined, local),
          ]);
        }
      } catch { /* no registry: keep the active runner's failure */ }
    }
    if (!current()) return;
    // Pieces that succeeded already landed; only the local stand-ins remain.
    if (taskList.status === "rejected" && nextTasks.status === "fulfilled") setTasks(nextTasks.value);
    if (contestantList.status === "rejected" && nextContestants.status === "fulfilled") setContestants(nextContestants.value);
    void loadFleetKeySlots().then((next) => { if (generation === refreshGeneration.current) { setKeySlots(next.slots); setRunnerKeys(next.active); } }).catch(() => { /* keep the last allowances */ });
    const failure = [taskList, contestantList, nextSystemPrompt]
      .find((result): result is PromiseRejectedResult => result.status === "rejected");
    setOffline(failure ? (failure.reason instanceof Error ? failure.reason.message : "Runner service unavailable") : null);
  }, [loadRegistry, loadQueues]);
  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!notice || notice.tone !== "ok") return;
    const timer = window.setTimeout(() => setNoticeState((current) => current === notice ? null : current), NOTICE_OK_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Full screen is a Run-tab-only affordance and must not outlive it: a stray
  // fixed panel would cover whichever tab the user switched to.
  useEffect(() => { if (tab !== "run") setFullscreen(false); }, [tab]);
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setFullscreen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  // Pull the OpenRouter catalog once so the spend estimator can fall back to
  // per-token pricing for models with no run history. Tolerant of failure —
  // pairs with history still estimate, priced pairs simply read "unpriced".
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const all = await request<ModelOption[]>("api/models?limit=2000");
        if (live) setCatalog(new Map(all.map((m) => [m.id, m])));
      } catch { /* estimator degrades to history-only tiers */ }
    })();
    return () => { live = false; };
  }, []);

  // --- Runner filter: one key per runner, applied to every block on the page ---
  const keyOf = useCallback((runner: RegistryRunner) => (runner.url ? runnerKey(runner) : runner.id), []);
  const labelFor = useCallback((key: string) => labelForKey(key, registry), [registry]);
  // /dev/evals?runner=<registry id> (the station window's "Open Eval Lab" on a runner block) opens filtered to that runner.
  const urlRunnerApplied = useRef(false);
  useEffect(() => {
    if (urlRunnerApplied.current || registry.length === 0) return;
    urlRunnerApplied.current = true;
    const wanted = new URLSearchParams(window.location.search).get("runner");
    const entry = wanted ? registry.find((runner) => runner.id === wanted) : undefined;
    if (entry) setRunnerFilter(keyOf(entry));
  }, [registry, keyOf]);
  const runnerOptions = useMemo(
    () => runnerFilterOptions(registry.filter((runner) => runner.url), (unified ?? []).map((run) => run.ranOn)),
    [registry, unified],
  );
  const runRanOn = useCallback((run: FleetRun) => ranOnKey(run, registry), [registry]);
  /** The /dev/splats tracker feed: per run, its splat stage, task deliverable and any splat job on a runner. */
  const [splatFeed, setSplatFeed] = useState<{ rows: Map<string, SplatRunRow>; incapable: Map<string, string>; unreachable: Set<string> } | null>(null);
  /** Where runs held by this PC get their splat: a runner id, or "local". Unset = the first other runner. */
  const [splatOnChoice, setSplatOnChoice] = useState<string | null>(null);
  useEffect(() => {
    try { setSplatOnChoice(window.localStorage.getItem(SPLAT_ON_KEY)); } catch { /* private mode: the default */ }
  }, []);
  const chooseSplatOn = useCallback((id: string) => {
    setSplatOnChoice(id);
    try { window.localStorage.setItem(SPLAT_ON_KEY, id); } catch { /* this page only */ }
  }, []);
  const splatRemotes = useMemo(
    () => registry.filter((runner) => runner.url && !isLoopbackUrl(runner.url)).map((runner) => ({ id: runner.id, name: runnerLabel(runner) })),
    [registry],
  );
  const splatOn = splatOnChoice === "local" ? "local" : (splatRemotes.find((r) => r.id === splatOnChoice) ?? splatRemotes[0])?.id ?? "local";
  const [splatQueuing, setSplatQueuing] = useState<ReadonlySet<string>>(new Set());
  const loadSplatFeed = useCallback(async () => {
    try {
      const response = await fetch("/api/dev/splat-release", { cache: "no-store", signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      if (!response.ok) return;
      const body = await response.json() as { runs?: SplatRunRow[]; runners?: { id: string; name: string; reachable: boolean; splat_capable: boolean }[] };
      setSplatFeed({
        unreachable: new Set((body.runners ?? []).filter((r) => !r.reachable).map((r) => r.id)),
        rows: new Map((body.runs ?? []).map((row) => [row.id, row])),
        // Reachable runners that report they cannot run splat jobs (tools missing): named on the card.
        incapable: new Map((body.runners ?? []).filter((r) => r.reachable && !r.splat_capable).map((r) => [r.id, r.name])),
      });
    } catch { /* keep the last answer; the cards say nothing new */ }
  }, []);
  /**
   * A splat job goes to the run's home runner (the one that made it) while it holds the run. A run whose home is
   * this PC can go to another runner instead (SPLAT ON): `send` = upload it there first, then queue.
   */
  const splatTargetFor = useCallback((run: FleetRun | undefined) => {
    if (!run) return { id: "", name: "active runner", local: false, send: false };
    const key = runRanOn(run);
    const home = registry.find((runner) => runner.url && keyOf(runner) === key);
    const own = homeJobRunner(run, home ? { id: home.id, name: runnerLabel(home), loopback: isLoopbackUrl(home.url) } : null);
    const other = own.local ? splatRemotes.find((r) => r.id === splatOn) : undefined;
    return other ? { ...other, local: false, send: true } : { ...own, send: false };
  }, [registry, keyOf, runRanOn, splatRemotes, splatOn]);
  const splatStateFor = useCallback((run: FleetRun): SplatMakeState => {
    if (!splatFeed) return { kind: "blocked", reason: SPLAT_CHECKING_REASON };
    const raw = splatMakeState(run, splatFeed.rows.get(run.run_id));
    // Name the job's runner the way the rest of the Eval Lab does (Local / Renderbox), not by its hostname.
    const named = (job: SplatRunJob) => { const runner = registry.find((entry) => entry.id === job.runnerId && entry.url); return runner ? { ...job, runner: runnerLabel(runner) } : job; };
    const state: SplatMakeState = raw.kind === "running" ? { ...raw, job: named(raw.job) } : raw.kind === "queued" && raw.job ? { ...raw, job: named(raw.job) } : raw;
    // While this PC is still uploading, name the runner it goes to.
    const sendingTo = state.kind === "queued" && !state.job ? registry.find((entry) => entry.id === splatFeed.rows.get(run.run_id)?.control?.runner_id) : undefined;
    if (state.kind === "queued" && sendingTo) return { ...state, detail: state.detail?.replace("a runner", runnerLabel(sendingTo)) };
    if (state.kind !== "eligible") return state;
    const target = splatTargetFor(run);
    const incapable = splatFeed.incapable.get(target.id);
    if (incapable) return { kind: "blocked", reason: `${target.name} cannot run splat jobs (its splat tools are missing)` };
    // Never fall back to this PC on its own: the splat is GPU-heavy, so the user picks.
    if (target.send && splatFeed.unreachable.has(target.id)) return { kind: "blocked", reason: `${target.name} cannot be reached; choose another runner under SPLAT ON` };
    return state;
  }, [splatFeed, splatTargetFor, registry]);
  const splatLive = useMemo(() => !!splatFeed && [...splatFeed.rows.values()].some((row) => row.job?.state === "running" || row.job?.state === "pending" || isSeeding(row)), [splatFeed]);
  useEffect(() => {
    if (tab !== "results") return;
    // Faster while a splat job is queued or running so the card's bar moves; slow otherwise.
    return startPoll(() => loadSplatFeed(), splatLive ? 10_000 : 30_000, { immediate: true });
  }, [tab, splatLive, loadSplatFeed]);
  const runs = useMemo(
    () => allRuns.filter((run) => matchesRunner(runnerFilter, runRanOn(run))),
    [allRuns, runnerFilter, runRanOn],
  );
  const cells = useMemo(
    () => unified ? matrixCellsFromUnified(unified.filter((run) => matchesRunner(runnerFilter, run.ranOn))) : activeCells,
    [unified, activeCells, runnerFilter],
  );
  /** Every runner's queue group, in registry order, filtered like everything else. */
  const queueGroups = useMemo(() => registry
    .filter((runner) => matchesRunner(runnerFilter, keyOf(runner)))
    .map((runner) => ({
      runner,
      key: keyOf(runner),
      label: runner.url ? runnerLabel(runner) : (activeRunnerName ?? runner.name),
      active: runner.id === activeRunnerId || (!runner.url && registry.length === 1),
      ...(queues[runner.id] ?? { state: null, error: null }),
      loading: !(runner.id in queues),
    }))
    // The launch target first: that is where new runs land.
    .sort((a, b) => Number(b.active) - Number(a.active)), [registry, runnerFilter, keyOf, queues, activeRunnerId, activeRunnerName]);
  /** The visible runners' jobs as one queue, for the matrix's queued/running marks and eligibility. */
  const queue = useMemo<QueueState | null>(() => {
    const states = queueGroups.map((group) => group.state).filter((state): state is QueueState => state !== null);
    if (!states.length) return null;
    const pending = states.flatMap((state) => [...state.pending, ...(state.running ? [state.running] : [])]);
    return {
      running: null, pending, done: [], paused: null,
      counts: { pending: pending.length, done: 0, running: 0, total: pending.length },
    };
  }, [queueGroups]);
  const queueJobs = queueGroups.reduce((total, group) => total + (group.state ? group.state.counts.pending + group.state.counts.running : 0), 0);
  const queuePaused = queueGroups.some((group) => group.state?.paused);
  const queuePendingCount = queueGroups.reduce((total, group) => total + (group.state ? group.state.counts.pending : 0), 0);

  // Poll every runner's queue while any of them has work moving; refresh the
  // rest when one finishes so its new runs show up.
  const queueMoving = Object.values(queues).some((entry) => entry.state && !entry.state.paused && (entry.state.counts.pending > 0 || entry.state.counts.running > 0));
  useEffect(() => {
    if (!queueMoving) return;
    // One read at a time and none from a hidden tab (startPoll): overlapping polls against a slow
    // runner doubled its load exactly when it was struggling, and a forgotten tablet tab polled forever.
    return startPoll(() => loadQueues(), 3000, { immediate: false });
  }, [queueMoving, loadQueues]);
  const wasMoving = useRef(false);
  useEffect(() => {
    if (wasMoving.current && !queueMoving) void refresh();
    wasMoving.current = queueMoving;
  }, [queueMoving, refresh]);

  // --- Distributed launches: targets, batches, rebalancing -------------------------------
  useEffect(() => {
    setBatches(readBatches());
    try {
      setAutoRebalance(window.localStorage.getItem(AUTO_REBALANCE_KEY) !== "off");
      setAutoBalanceAll(window.localStorage.getItem(AUTO_BALANCE_ALL_KEY) === "on");
    } catch { /* defaults */ }
  }, []);
  const saveBatches = useCallback((update: (list: DistributedBatch[]) => DistributedBatch[]) => {
    setBatches((list) => { const next = update(list); writeBatches(next); return next; });
  }, []);
  const changeAutoBalanceAll = (on: boolean) => {
    setAutoBalanceAll(on);
    try { window.localStorage.setItem(AUTO_BALANCE_ALL_KEY, on ? "on" : "off"); } catch { /* this page only */ }
  };
  const changeAutoRebalance = (on: boolean) => {
    setAutoRebalance(on);
    try { window.localStorage.setItem(AUTO_REBALANCE_KEY, on ? "on" : "off"); } catch { /* this page only */ }
  };
  // The launch target starts as the active runner, as before.
  useEffect(() => { if (activeRunnerId && targets.length === 0) setTargets([activeRunnerId]); }, [activeRunnerId, targets.length]);
  const pickableRunners = useMemo(() => registry.filter((runner) => runner.url), [registry]);
  const launchTargets = useMemo(() => pickableRunners.filter((runner) => targets.includes(runner.id)), [pickableRunners, targets]);
  const distributed = launchTargets.length >= 2;
  const toggleTarget = (id: string) => setTargets((current) => (
    current.includes(id) ? (current.length > 1 ? current.filter((entry) => entry !== id) : current) : [...current, id]
  ));
  const targetName = launchTargets.length === 1
    ? (launchTargets[0].id === activeRunnerId ? activeRunnerName ?? launchTargets[0].name : launchTargets[0].name)
    : activeRunnerName;

  /** "Local" / "Renderbox" for a registry id. */
  const labelOfId = useCallback((id: string) => {
    const runner = registry.find((entry) => entry.id === id);
    return runner?.url ? runnerLabel(runner) : (runner?.name ?? id);
  }, [registry]);
  const durationHistory = useMemo(() => buildDurationHistory(
    (unified ?? []).map((run) => ({ task: run.task, contestant: run.contestant, status: run.status, durationS: run.local?.durationS ?? null })),
    tasks,
  ), [unified, tasks]);
  const durationOf = useCallback((key: string) => estimateDurationS(durationHistory, key), [durationHistory]);
  const routeOf = useCallback((slug: string) => contestants.find((c) => c.slug === slug)?.provider_route ?? "openrouter", [contestants]);

  const finishedRuns = useMemo(() => (unified ?? []).map((run) => ({ id: run.id, task: run.task, contestant: run.contestant, mode: run.mode, status: run.status })), [unified]);
  const batchViews = useMemo(() => {
    const states = Object.fromEntries(Object.entries(queues).map(([id, entry]) => [id, entry.state
      ? { pending: entry.state.pending, running: entry.state.running, done: entry.state.done } : null]));
    return batches.map((batch) => {
      const progress = batchProgress(batch, states, durationOf, Date.now(), finishedRuns);
      // Until every runner of the batch has answered once, it can't be called finished.
      const loaded = batch.runners.every((id) => id in queues);
      return { batch, progress, live: !loaded || !progress.finished };
    });
  }, [batches, queues, durationOf, finishedRuns]);
  const liveBatch = [...batchViews].reverse().find((view) => view.live) ?? null;

  const batchesRef = useRef(batches);
  batchesRef.current = batches;
  const routesCache = useRef(new Map<string, { routes: Set<string> | null; at: number }>());
  const routesFor = useCallback(async (id: string) => {
    const hit = routesCache.current.get(id);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.routes;
    const routes = await runnerRoutes(id);
    routesCache.current.set(id, { routes, at: Date.now() });
    setRoutesById((current) => ({ ...current, [id]: routes }));
    return routes;
  }, []);

  /** A move that went through: a job of a remembered batch now belongs to its new runner. */
  const recordMove = useCallback((move: Move) => {
    const key = pairKey(move.job.task, move.job.contestant);
    saveBatches((current) => current.map((batch) => (key in batch.assigned && batch.mode === (move.job.mode || "full")
      ? { ...batch, assigned: { ...batch.assigned, [key]: move.to }, runners: batch.runners.includes(move.to) ? batch.runners : [...batch.runners, move.to] }
      : batch)));
  }, [saveBatches]);

  /**
   * Carry out moves one by one: each receiving runner gets the dev PC's tasks and contestants first
   * (a job queued normally may name a task it has never seen), then every job is queued there before
   * it is taken off its old runner. Returns one line per move for the notice.
   */
  const executeMoves = useCallback(async (moves: Move[]): Promise<{ lines: string[]; moved: number; doubled: boolean }> => {
    const lines: string[] = [];
    let moved = 0;
    let doubled = false;
    const syncFailed = new Map<string, string>();
    for (const to of [...new Set(moves.map((move) => move.to))]) {
      try { await syncContent(to); }
      catch (error) { syncFailed.set(to, error instanceof Error ? error.message : "no answer"); }
    }
    for (const move of moves) {
      const what = `${move.job.task} · ${move.job.contestant}`;
      const from = labelOfId(move.from);
      const to = labelOfId(move.to);
      const syncError = syncFailed.get(move.to);
      if (syncError) { lines.push(`${what} stayed on ${from} (content sync to ${to} failed: ${syncError})`); continue; }
      const outcome = await moveJob(move, moveApi);
      if (outcome.status === "moved") {
        moved += 1;
        recordMove(move);
        lines.push(`moved ${what} from ${from} to ${to}`);
      } else if (outcome.status === "doubled") {
        doubled = true;
        lines.push(`${what}: ${outcome.reason}; remove one copy`);
      } else {
        lines.push(`${what} stayed on ${from} (${outcome.reason})`);
      }
    }
    return { lines, moved, doubled };
  }, [labelOfId, recordMove]);

  /** One balancing pass: each idle runner takes one waiting eval from the busiest runner. */
  const rebalanceOnce = useCallback(async (manual: boolean, scope: "batch" | "all") => {
    const list = batchesRef.current;
    const stamp = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (scope === "batch" && !list.length) { if (manual) setRebalanceNote("Nothing to rebalance: no distributed batch."); return; }
    const runnerIds = scope === "all"
      ? registry.filter((runner) => runner.url).map((runner) => runner.id)
      : [...new Set(list.flatMap((batch) => batch.runners))];
    const pass = async () => {
      setRebalancing(true);
      try {
        const views: RebalanceQueue[] = await Promise.all(runnerIds.map(async (id) => {
          try {
            const q = await request<QueueState>(queueReadPath(), { signal: AbortSignal.timeout(QUEUE_TIMEOUT_MS) }, id);
            return { runnerId: id, reachable: true, paused: !!q.paused, running: q.counts.running, pending: q.pending, routes: await routesFor(id) };
          } catch {
            return { runnerId: id, reachable: false, paused: false, running: 0, pending: [], routes: null };
          }
        }));
        const inBatch = scope === "all"
          ? () => true
          : (job: QueueJob) => list.some((batch) => (job.mode || "full") === batch.mode && pairKey(job.task, job.contestant) in batch.assigned);
        const moves = planMoves(views, { inBatch, routeOf });
        if (!moves.length) {
          setRebalanceNote(`${stamp} · nothing to move: no idle runner, or no waiting ${scope === "all" ? "eval" : "batch job"} it can take.`);
          return;
        }
        const result = await executeMoves(moves);
        if (result.doubled) setNotice("Rebalance: a run may happen twice. Remove one copy in QUEUES.", "error");
        setRebalanceNote(`${stamp} · ${result.lines.join("; ")}.`);
        await loadQueues();
      } finally { setRebalancing(false); }
    };
    const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
    if (locks) {
      // One rebalancer per browser: a second Eval Lab tab waits its turn instead of racing.
      await locks.request("eval-lab-rebalance", { ifAvailable: true }, async (lock) => {
        if (lock) await pass();
        else if (manual) setRebalanceNote("Another Eval Lab tab is rebalancing right now.");
      });
    } else await pass();
  }, [registry, routeOf, routesFor, executeMoves, loadQueues, setNotice]);

  /** Spread or single moves started from QUEUES: same safe path, with a notice of what happened. */
  const runManualMoves = useCallback(async (moves: Move[], what: string) => {
    if (!moves.length) return;
    setMoving(true);
    try {
      const result = await executeMoves(moves);
      const text = `${what}: ${result.moved} of ${moves.length} moved. ${result.lines.join("; ")}.`;
      setNotice(text, result.moved === moves.length ? "ok" : "error");
      await loadQueues();
    } catch (error) { fail(error, "Could not move runs"); }
    finally { setMoving(false); }
  }, [executeMoves, loadQueues, setNotice, fail]);

  /** MOVE TO on one waiting eval: refuses up front when the target lacks the job's provider key. */
  const moveOne = useCallback(async (job: QueueJob, from: string, to: string) => {
    const routes = await routesFor(to);
    const route = routeOf(job.contestant);
    if (!routes) { setNotice(`Not moved: ${labelOfId(to)}'s keys could not be read.`, "error"); return; }
    if (!routes.has(route)) { setNotice(`Not moved: ${labelOfId(to)} has no ${route} key for ${job.contestant}.`, "error"); return; }
    await runManualMoves([{ job, from, to }], `Move to ${labelOfId(to)}`);
  }, [routesFor, routeOf, labelOfId, runManualMoves, setNotice]);

  const rebalanceRef = useRef(rebalanceOnce);
  rebalanceRef.current = rebalanceOnce;
  const hasLiveBatch = liveBatch !== null;
  /** The batch the QUEUES tab shows: the live one, else the last one until dismissed. */
  const shownBatch = liveBatch ?? batchViews[batchViews.length - 1] ?? null;
  batchSinceRef.current = batchDoneSince([...batchViews.filter((view) => view.live), ...(shownBatch ? [shownBatch] : [])].map((view) => view.batch));
  const [spreadFor, setSpreadFor] = useState<string | null>(null);
  const openSpread = (id: string) => {
    setSpreadFor((current) => (current === id ? null : id));
    for (const runner of pickableRunners) void routesFor(runner.id);
  };
  /** Every launchable runner as a spread or move target: reachable, its queued work, its keys. */
  const spreadRunners: SpreadRunner[] = useMemo(() => pickableRunners.map((runner) => ({
    id: runner.id,
    label: runnerLabel(runner),
    key: keyOf(runner),
    reachable: !!queues[runner.id]?.state,
    backlogS: queueBacklogS(queues[runner.id]?.state, durationOf),
    routes: runner.id in routesById ? routesById[runner.id] : undefined,
  })), [pickableRunners, keyOf, queues, durationOf, routesById]);
  const autoScope: "batch" | "all" | null = autoBalanceAll ? "all" : autoRebalance && hasLiveBatch ? "batch" : null;
  useEffect(() => {
    if (!autoScope) return;
    // startPoll: a pass still moving jobs (or a hidden tab) skips the beat instead of starting a second pass.
    return startPoll(() => rebalanceRef.current(false, autoScope), REBALANCE_EVERY_MS, { immediate: false });
  }, [autoScope]);

  const modeCells = useMemo(() => cellsForMode(cells, mode), [cells, mode]);
  const modeRuns = useMemo(
    () => runs.filter((run) => (run.mode || "full") === mode),
    [runs, mode],
  );
  const modeTasks = useMemo(() => tasks.filter((task) => taskSupportsMode(task, mode)), [tasks, mode]);
  const matrix = useMemo(() => matrixByPair(modeCells), [modeCells]);
  const doneCosts = useMemo(() => doneCostByPair(runs, tasks, mode), [runs, tasks, mode]);
  const activeKeys = useMemo(() => activePairKeys(queue, mode), [queue, mode]);
  const contestantSlugs = useMemo(() => contestants.map((c) => c.slug), [contestants]);
  const counts = useMemo(
    () => selectionCounts(selection, cells, queue, skipCompleted, mode),
    [selection, cells, queue, skipCompleted, mode],
  );

  // Spend estimate. Estimate only the pairs that will actually run — the
  // eligible subset the launch button would enqueue — so "est. $X" tracks the
  // eligible count, not the raw selection.
  const eligibleSelection = useMemo(() => {
    if (!skipCompleted) return selection;
    const next = new Set<string>();
    for (const key of selection) {
      if (currentSuccessful(matrix.get(key)) > 0) continue;
      if (activeKeys.has(key)) continue;
      next.add(key);
    }
    return next;
  }, [selection, skipCompleted, matrix, activeKeys]);
  const spendHistory = useMemo(() => buildSpendHistory(modeRuns, modeTasks), [modeRuns, modeTasks]);
  const modelById = useMemo(() => new Map(contestants.map((c) => [c.slug, c.model])), [contestants]);
  const priceForSlug = useCallback((slug: string) => {
    const id = modelById.get(slug);
    return tokenPriceFromOption(id ? catalog.get(id) : null);
  }, [modelById, catalog]);
  const estimate = useMemo(
    () => estimateSelection(eligibleSelection, spendHistory, priceForSlug),
    [eligibleSelection, spendHistory, priceForSlug],
  );
  const estTotal = formatEstUsd(estimate.totalUsd);
  // A key at or over its monthly allowance starts no NEW paid run (running ones finish). Fleet spend, each chosen
  // runner's own active key; unknown spend or keys fail open here (the runner's console still refuses).
  const spendGate = useMemo(() => {
    const ids = launchTargets.map((runner) => runner.id);
    const groups = groupByContestant(eligibleSelection);
    const blocked = blockedRoutesByRunner(spendAll, new Date(), keySlots, runnerKeys, ids, [...new Set(groups.map((g) => routeOf(g.contestant)))]);
    const stopped = new Map<string, { pairs: number; statuses: KeyAllowance[] }>();
    for (const group of groups) {
      const statuses = contestantBlocks(routeOf(group.contestant), blocked, ids);
      if (statuses) stopped.set(group.contestant, { pairs: group.tasks.length, statuses });
    }
    const pairs = [...stopped.values()].reduce((sum, entry) => sum + entry.pairs, 0);
    const reasons = [...new Set([...stopped.values()].flatMap((entry) => entry.statuses.map((status) => status.reason ?? "")).filter(Boolean))];
    return { blocked, stopped, pairs, all: pairs > 0 && pairs >= eligibleSelection.size, reasons };
  }, [launchTargets, eligibleSelection, spendAll, keySlots, runnerKeys, routeOf]);
  // A key is shared by every runner but each console only sees its own runs: tell them the fleet's month spend, so a
  // runner far from the allowance on its own still stops at the fleet's. Sent on every launch and when the numbers refresh.
  const fleetPush = useMemo(() => (spendAll ? fleetMonthTotals(spendAll, new Date(), keySlots) : null), [spendAll, keySlots]);
  const fleetPushRef = useRef<FleetSpendPush | null>(null);
  fleetPushRef.current = fleetPush;
  const pushFleetSpend = useCallback(async (runnerIds: (string | null | undefined)[]) => {
    const body = fleetPushRef.current;
    if (!body || body.totals.length === 0) return; // nothing spent this month: nothing to raise a console's own figure with
    await Promise.all(runnerIds.map((id) => request("api/spend/fleet", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    }, id).catch(() => null))); // an older or unreachable console just keeps enforcing its own runs
  }, []);
  useEffect(() => { if (fleetPush && registry.length) void pushFleetSpend(registry.map((runner) => runner.id)); }, [fleetPush, registry, pushFleetSpend]);
  const estBreakdown = useMemo(() => {
    const parts = [...estimate.perModelUsd.entries()].sort((a, b) => b[1] - a[1]).map(([slug, usd]) => `${slug} ${formatEstUsd(usd)}`);
    return parts.length > 3 ? `${parts.slice(0, 3).join(" · ")} · +${parts.length - 3} more` : parts.join(" · ");
  }, [estimate]);
  const estTooltip = useMemo(() => {
    const lines = [...estimate.perModelUsd.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([slug, usd]) => `${slug}: est. ${formatEstUsd(usd)}`);
    if (estimate.unknownPairs > 0) lines.push(`${estimate.unknownPairs} pair(s) unpriced (no history or pricing)`);
    return lines.join("\n") || "no runs selected";
  }, [estimate]);

  // Column filters remove task columns from view; scope + bulk actions then
  // operate over the VISIBLE task set (filter composes with scope).
  const filterActive = taskFilterActive(taskFilter);
  const visibleTasks = useMemo(() => filterTasks(tasks, taskFilter), [tasks, taskFilter]);
  const visibleSupportedTaskIds = useMemo(
    () => visibleTasks.filter((task) => taskSupportsMode(task, mode)).map((task) => task.id),
    [visibleTasks, mode],
  );
  const visibleDoneCost = useMemo(() => {
    let total = 0;
    for (const task of visibleTasks) {
      if (!taskSupportsMode(task, mode)) continue;
      for (const contestant of contestants) total += doneCosts.get(pairKey(task.id, contestant.slug)) || 0;
    }
    return total;
  }, [visibleTasks, contestants, doneCosts, mode]);
  const categories = useMemo(() => taskCategories(tasks), [tasks]);

  // Animated variants in the matrix: a variant cell is queueable only with its base selected for the same model or where a
  // finished base run exists on a chosen runner (lib/variantCells); blocked cells say why and never stay in the selection.
  const holdersOfSource = useMemo(() => sourceHolders(allRuns, runRanOn), [allRuns, runRanOn]);
  const variantCtx = useMemo<VariantPairContext>(() => ({
    tasks, holders: holdersOfSource, targetKeys: launchTargets.map(keyOf), labelFor,
  }), [tasks, holdersOfSource, launchTargets, keyOf, labelFor]);
  const hasVariantTasks = useMemo(() => tasks.some((task) => task.variant), [tasks]);
  // Blocked variant cells (no source to animate) are not counted when a row, column or the corner says "all selected".
  const isBlocked = useCallback((task: string, contestant: string) => variantPairBlock(task, contestant, selection, variantCtx) !== null, [selection, variantCtx]);
  useEffect(() => {
    if (!hasVariantTasks) return;
    const { kept, dropped } = pruneBlockedVariants(selection, variantCtx);
    if (dropped) setSelection(kept);
  }, [selection, variantCtx, hasVariantTasks]);
  const idOfRunnerKey = useCallback((key: string) => registry.find((runner) => runner.url && keyOf(runner) === key)?.id ?? null, [registry, keyOf]);

  // Scope narrows every header / select-all action; combined with the filter it
  // reaches only the visible-and-in-scope rectangle.
  const active = scopeActive(scope);
  const inScopeModels = useMemo(() => scopedModels(scope, contestantSlugs), [scope, contestantSlugs]);
  const inScopeTasks = useMemo(
    () => scopedTasks(scope, visibleSupportedTaskIds),
    [scope, visibleSupportedTaskIds],
  );
  const modelMuted = (slug: string) => scope.models.size > 0 && !scope.models.has(slug);
  const taskMuted = (id: string) => scope.tasks.size > 0 && !scope.tasks.has(id);
  const changeMode = (nextMode: RunMode) => {
    setMode(nextMode);
    setSelection(new Set());
  };
  // Corner / SELECT ALL / SELECT UNRUN union in-scope pairs while a scope is
  // active (so successive family scopes accumulate); with no scope they replace,
  // preserving the exact pre-scope behaviour.
  const selectAllInScope = () => setSelection((s) => {
    if (!active) return new Set(scopedAllKeys(scope, visibleSupportedTaskIds, contestantSlugs));
    const next = new Set(s);
    for (const k of scopedAllKeys(scope, visibleSupportedTaskIds, contestantSlugs)) next.add(k);
    return next;
  });
  const clearInScope = () => setSelection((s) => {
    const next = new Set(s);
    for (const k of scopedAllKeys(scope, visibleSupportedTaskIds, contestantSlugs)) next.delete(k);
    return next;
  });
  const selectUnrunInScope = () => setSelection((s) => {
    const unrun = scopedUnrunSelection(
      scope,
      visibleSupportedTaskIds,
      contestantSlugs,
      cells,
      queue,
      mode,
    );
    if (!active) return unrun;
    const next = new Set(s);
    for (const k of unrun) next.add(k);
    return next;
  });

  /** False when the launch must not go ahead: everything is blocked by an allowance, or the operator declined the partial launch. */
  function confirmSpendGate(): boolean {
    if (spendGate.pairs === 0) return true;
    if (spendGate.all) { setNotice(`Nothing queued: ${spendGate.reasons.join("; ")}.`, "error"); return false; }
    const names = [...spendGate.stopped.keys()].join(", ");
    return window.confirm(`These models are blocked by a monthly allowance and will NOT be queued: ${names}.\n\n${spendGate.reasons.join("\n")}\n\nQueue the other runs?`);
  }

  async function launch() {
    if (!counts.eligible) return;
    if (!confirmSpendGate()) return;
    setBusy(true); setNotice(null);
    // The dev PC owns tasks/ + contestants.yaml; the runner must match before
    // anything is queued, or it would run stale (or unknown) tasks.
    // One chosen runner: today's launch, aimed at it (the active runner by default).
    const target = launchTargets[0]?.id;
    let sync: ContentSyncResult;
    try { sync = await syncContent(target); }
    catch (error) {
      setNotice(`Content sync failed, nothing queued: ${error instanceof Error ? error.message : "unknown error"}`, "error");
      setBusy(false);
      return;
    }
    await pushFleetSpend([target]);
    try {
      // Selection is a free-form set of pairs; the backend batch endpoint takes
      // task × contestant lists, so we issue one call per model and aggregate.
      const groups = groupByContestant(selection).filter((group) => !spendGate.stopped.has(group.contestant));
      let enqueued = 0;
      let skipped = 0;
      for (const group of groups) {
        const result = await request<{ enqueued: number; skipped: { reason: string }[] }>("api/batch", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ tasks: group.tasks, contestants: [group.contestant], skip_completed: skipCompleted, mode }),
        }, target);
        enqueued += result.enqueued;
        skipped += result.skipped?.length || 0;
      }
      setNotice(`${sync.synced ? `Synced ${sync.files} content files to the runner. ` : ""}Queued ${enqueued} run${enqueued === 1 ? "" : "s"}${skipped ? `; skipped ${skipped} existing/active pair${skipped === 1 ? "" : "s"}` : ""}.`);
      setTab("queue");
      await refresh();
    } catch (error) {
      fail(error, "Could not queue runs");
    } finally { setBusy(false); }
  }

  /**
   * A launch across several runners: sync each one's content and read its keys, split the pairs
   * by estimated duration (each to a runner holding its provider key), queue each share on its
   * runner, and remember the batch so it can be shown and kept balanced as one unit.
   */
  async function launchDistributed() {
    if (!counts.eligible) return;
    if (!confirmSpendGate()) return;
    setBusy(true); setNotice(null);
    try {
      const prepared = await Promise.all(launchTargets.map(async (runner) => {
        const label = runnerLabel(runner);
        try { await syncContent(runner.id); }
        catch (error) { return { runner, label, routes: null, problem: `content sync failed (${error instanceof Error ? error.message : "no answer"})` }; }
        await pushFleetSpend([runner.id]);
        const routes = await runnerRoutes(runner.id);
        routesCache.current.set(runner.id, { routes, at: Date.now() });
        return { runner, label, routes, problem: routes ? null : "its keys could not be read" };
      }));
      const ready = prepared.filter((entry): entry is typeof entry & { routes: Set<string> } => entry.routes !== null);
      const problems = prepared.filter((entry) => entry.problem).map((entry) => `${entry.label}: ${entry.problem}, so it got no runs`);
      if (!ready.length) { setNotice(`Nothing queued. ${problems.join("; ")}.`, "error"); return; }
      const backlog = (id: string) => {
        const state = queues[id]?.state;
        if (!state) return 0;
        return [...state.pending, ...(state.running ? [state.running] : [])]
          .filter((job) => (!job.type || job.type === "eval") && job.task)
          .reduce((total, job) => total + durationOf(pairKey(job.task, job.contestant)), 0);
      };
      const targetsForSplit: SplitTarget[] = ready.map((entry) => ({ id: entry.runner.id, label: entry.label, routes: new Set([...entry.routes].filter((route) => !spendGate.blocked.get(entry.runner.id)?.has(route))), backlogS: backlog(entry.runner.id) }));
      const split = splitPairs([...eligibleSelection], targetsForSplit, {
        durationOf, routeOf, dependsOn: (task) => tasks.find((entry) => entry.id === task)?.depends_on ?? null,
        // An animated variant whose base is not in this batch starts from a finished run, so it goes where that run is.
        sourceRunners: (key) => { const { task, contestant } = parsePairKey(key); return sourceRunnerIds(task, contestant, tasks, holdersOfSource, idOfRunnerKey); },
      });
      const assigned: Record<string, string> = {};
      const shares: string[] = [];
      let skipped = 0;
      for (const entry of ready) {
        const keys = split.byRunner.get(entry.runner.id) ?? [];
        if (!keys.length) continue;
        let enqueued = 0;
        try {
          for (const group of groupByContestant(new Set(keys))) {
            const result = await request<{ enqueued: number; jobs?: QueueJob[]; skipped?: unknown[] }>("api/batch", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ tasks: group.tasks, contestants: [group.contestant], skip_completed: skipCompleted, mode }),
            }, entry.runner.id);
            enqueued += result.enqueued;
            skipped += result.skipped?.length || 0;
            for (const job of result.jobs ?? []) assigned[pairKey(job.task, job.contestant)] = entry.runner.id;
          }
        } catch (error) {
          problems.push(`${entry.label}: ${error instanceof Error ? error.message : "queueing failed"} (${keys.length - enqueued} of its runs not queued)`);
        }
        if (enqueued) shares.push(`${entry.label} ${enqueued}`);
      }
      const queued = Object.keys(assigned).length;
      if (queued) {
        const batch: DistributedBatch = {
          id: `b${Date.now().toString(36)}`, createdIso: new Date().toISOString(), mode,
          runners: [...new Set(Object.values(assigned))], assigned,
        };
        saveBatches((list) => [...list, batch]);
      }
      const reasons = [...new Set(split.unlaunchable.map((entry) => entry.reason))];
      const parts = [
        queued ? `Queued ${queued} run${queued === 1 ? "" : "s"} across ${shares.join(" · ")}` : "Nothing queued",
        skipped ? `skipped ${skipped} existing/active pair${skipped === 1 ? "" : "s"}` : null,
        split.unlaunchable.length ? `not launched: ${split.unlaunchable.length} (${reasons.join("; ")})` : null,
        ...problems,
      ].filter(Boolean);
      setNotice(`${parts.join("; ")}.`, problems.length || split.unlaunchable.length || !queued ? "error" : "ok");
      setTab("queue");
      await refresh();
    } catch (error) {
      fail(error, "Could not queue runs");
    } finally { setBusy(false); }
  }

  /** Queue actions go to the runner the row belongs to ("" = the active runner). */
  async function clearPending(runnerId: string, label: string, state: QueueState | null) {
    const count = state?.pending.length || 0;
    if (!count || !window.confirm(
      `Remove all ${count} pending run${count === 1 ? "" : "s"} on ${label}?\n\n` +
      "The active run will not be interrupted.",
    )) return;
    try {
      await request("api/queue/clear", { method: "POST" }, runnerId);
      setNotice(`Removed ${count} pending run${count === 1 ? "" : "s"} on ${label}.`);
      await loadQueues();
    } catch (error) { fail(error, "Could not clear queue"); }
  }

  async function removePending(job: QueueJob, runnerId: string, label: string) {
    if (!window.confirm(
      job.type && job.type !== "eval" ? `Remove ${job.type} for ${job.run_id} from the ${label} queue?` : `Remove ${job.task} · ${job.contestant} from the ${label} queue?`,
    )) return;
    try {
      await request(`api/queue/pending/${encodeURIComponent(job.id)}`, { method: "DELETE" }, runnerId);
      setNotice(`Removed pending run ${job.id} on ${label}.`);
      await loadQueues();
    } catch (error) { fail(error, "Could not remove pending run"); }
  }

  async function pauseQueue(runnerId: string, label: string) {
    try {
      const result = await request<{ paused: boolean; after_current: boolean }>(
        "api/queue/pause", { method: "POST" }, runnerId,
      );
      setNotice(result.after_current ? `${label} queue will pause after the active run.` : `${label} queue paused.`);
      await loadQueues();
    } catch (error) { fail(error, "Could not pause queue"); }
  }

  async function cancelCurrent(runnerId: string, label: string, state: QueueState | null) {
    const current = state?.running;
    if (!current || !current.cancellable) return;
    if (!window.confirm(
      `Stop the active Blender run ${current.id} on ${label}?\n\n` +
      "The current run will be marked cancelled. Pending jobs are preserved.",
    )) return;
    try {
      await request<{ job_id: string; accepted: boolean }>(
        "api/queue/cancel", { method: "POST" }, runnerId,
      );
      setNotice(`Cancellation requested for ${current.id} on ${label}.`);
      await loadQueues();
    } catch (error) {
      fail(error, "Could not stop current run");
    }
  }

  async function resumeQueue(runnerId: string, label: string) {
    try {
      await request("api/queue/resume", { method: "POST" }, runnerId);
      setNotice(`${label} queue resumed.`);
      await loadQueues();
    } catch (error) { fail(error, "Could not resume queue"); }
  }

  async function openRun(runId: string, runnerId = "") {
    try { setDetail({ ...await request<RunDetail>(`api/runs/${encodeURIComponent(runId)}`, undefined, runnerId), runner_id: runnerId }); }
    catch (error) { fail(error, "Could not load run"); }
  }

  async function setPublished(run: FleetRun | RunDetail, published: boolean) {
    const runId = "run_id" in run ? run.run_id : "";
    try {
      await request(`api/runs/${encodeURIComponent(runId)}/publication`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ published }),
      }, run.runner_id);
      setAllRuns((list) => list.map((item) => item.run_id === runId ? { ...item, published } : item));
      setDetail((item) => item?.run_id === runId ? { ...item, published } : item);
    } catch (error) { fail(error, "Could not update publication"); }
  }

  async function deleteRun(run: FleetRun | RunDetail) {
    const runId = run.run_id;
    if (!window.confirm(`Permanently delete run ${runId}?\n\nThis removes its metrics, renders, video, orbit, and 3D scene.`)) return;
    try {
      await request(`api/runs/${encodeURIComponent(runId)}`, { method: "DELETE" }, run.runner_id);
      setAllRuns((list) => list.filter((item) => item.run_id !== runId));
      setDetail((item) => item?.run_id === runId ? null : item);
      setNotice(`Deleted run ${runId}.`);
      await refresh();
    } catch (error) { fail(error, "Could not delete run"); }
  }

  /**
   * Queue a generic job type for runs, one request per target runner (POST api/jobs), so OPTIMIZE GLB and
   * MAKE SPLAT share one path. Every runner's outcome is reported; one failing runner doesn't stop the others.
   */
  async function queueRunJobs(type: string, runIds: string[], targetFor: (run: FleetRun | undefined) => { id: string; name: string; local: boolean }, idempotency?: string, localNote = " on the dev PC (only copy)"): Promise<{ outcomes: string[]; queuedAny: boolean; failedAny: boolean }> {
    const byRunner = new Map<string, { name: string; local: boolean; ids: string[] }>();
    for (const id of runIds) {
      const target = targetFor(allRuns.find((item) => item.run_id === id));
      const entry = byRunner.get(target.id) ?? { name: target.name, local: target.local, ids: [] };
      entry.ids.push(id);
      byRunner.set(target.id, entry);
    }
    const outcomes: string[] = [];
    let queuedAny = false;
    let failedAny = false;
    for (const [runnerId, { name, local, ids }] of byRunner) {
      try {
        const part = await request<{ jobs: unknown[]; deduped: boolean }>("api/jobs", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ type, subject: { runs: ids }, origin: "eval-lab", ...(idempotency ? { idempotency_key: `${idempotency}:${runnerId}` } : {}) }),
        }, runnerId);
        queuedAny = true;
        let text = `${name}: queued ${part.jobs.length}${part.deduped ? " (some already queued)" : ""}${local ? localNote : ""}`;
        try {
          const q = await request<QueueState>(queueReadPath(), undefined, runnerId);
          if (q.paused) text += " — queue PAUSED, resume it to run them";
        } catch { /* the pause note is best-effort */ }
        outcomes.push(text);
      } catch (error) {
        failedAny = true;
        outcomes.push(`${name}: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
    return { outcomes, queuedAny, failedAny };
  }

  // Queue optimize-glb for the selected runs. The target is the run's non-loopback holder (jobRunnerFor): the
  // runner is the workhorse, and mutating the dev PC's synced copy would make run sync report a conflict. Only
  // runs held solely by the dev PC run locally (said in the notice).
  async function optimizeGlb(runIds: string[]) {
    if (!runIds.length) return;
    const { outcomes, queuedAny, failedAny } = await queueRunJobs("optimize-glb", runIds, (run) => (run ? jobRunnerFor(run) : { id: "", name: "active runner", local: false }));
    setNotice(`optimize-glb — ${outcomes.join("; ")}.${queuedAny ? " Results sync back automatically." : ""}`, failedAny ? "error" : "ok");
    if (queuedAny) setTab("queue");
    await refresh();
  }

  /** Runs held by this PC, for another runner: the dev server uploads each one over the LAN, then queues it
   *  (lib/splatControl, the same path as PROCESS RUNS on /dev/splats). */
  async function sendForSplat(target: { id: string; name: string }, ids: string[]): Promise<{ outcomes: string[]; failedAny: boolean }> {
    let accepted = 0;
    const problems: string[] = [];
    try {
      for (let start = 0; start < ids.length; start += MAX_PROCESS_PER_CLICK) {
        const response = await fetch("/api/dev/splat-process", {
          method: "POST",
          headers: { "content-type": "application/json", ...DEV_WRITE_HEADERS },
          body: JSON.stringify({ runner_id: target.id, run_ids: ids.slice(start, start + MAX_PROCESS_PER_CLICK) }),
        });
        const body = await response.json() as { error?: string; accepted?: string[]; already?: string[]; rejected?: { run_id: string; reason: string }[] };
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
        accepted += (body.accepted?.length ?? 0) + (body.already?.length ?? 0);
        problems.push(...(body.rejected ?? []).map((r) => `${r.run_id}: ${r.reason}`));
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : "could not send");
    }
    const outcomes = accepted ? [`${target.name}: sending ${accepted} run${accepted === 1 ? "" : "s"} from this PC, then queuing`] : [];
    return { outcomes: [...outcomes, ...problems.map((p) => `${target.name}: ${p}`)], failedAny: problems.length > 0 };
  }

  // MAKE SPLAT(S): queue splat jobs on each run's home runner. Splats are GPU-heavy, so a bulk request says
  // how many and roughly how long before anything is queued; a single card click goes straight through.
  async function makeSplats(runIds: string[], ask: boolean) {
    const ids = runIds.filter((id) => { const run = allRuns.find((item) => item.run_id === id); return !!run && splatStateFor(run).kind === "eligible"; });
    if (!ids.length) return;
    if (ask) {
      const perRunner = new Map<string, number>();
      for (const id of ids) { const name = splatTargetFor(allRuns.find((item) => item.run_id === id)).name; perRunner.set(name, (perRunner.get(name) ?? 0) + 1); }
      const lines = [...perRunner].map(([name, count]) => `  ${name}: ${count} run${count === 1 ? "" : "s"}, about ${fmtHours(count * SPLAT_JOB_MINUTES)}`);
      if (!window.confirm(
        `Make splats for ${ids.length} run${ids.length === 1 ? "" : "s"}?\n\n${lines.join("\n")}\n\n` +
        `Splat jobs are GPU-heavy: roughly ${SPLAT_JOB_MINUTES} min each, one at a time per runner. A queued eval stops a running splat, which resumes later.`,
      )) return;
    }
    setSplatQueuing(new Set(ids));
    try {
      const targetOf = (id: string) => splatTargetFor(allRuns.find((item) => item.run_id === id));
      const sending = ids.filter((id) => targetOf(id).send);
      const direct = ids.filter((id) => !targetOf(id).send);
      const queued = direct.length
        ? await queueRunJobs("splat", direct, splatTargetFor, `eval-lab-splat:${Date.now().toString(36)}`, " on the dev PC")
        : { outcomes: [], failedAny: false };
      const sent = sending.length ? await sendForSplat(targetOf(sending[0]), sending) : { outcomes: [], failedAny: false };
      const outcomes = [...queued.outcomes, ...sent.outcomes];
      const failedAny = queued.failedAny || sent.failedAny;
      setNotice(`Splat — ${outcomes.join("; ")}.${failedAny ? "" : " Each card shows its splat job; the splat syncs back when it is done."}`, failedAny ? "error" : "ok");
    } finally { setSplatQueuing(new Set()); }
    // The cards pick up the new jobs from the feed; it can take a while, so the button does not wait for it.
    void loadSplatFeed();
  }

  // FINISH: continue runs that stopped at their time or tool-call limit (job type eval-resume). Only the runner
  // that holds a run can do it, so each request goes to that runner; one failing run never stops the others, and
  // the notice says what was queued where.
  async function finishRuns(runIds: string[]) {
    if (!runIds.length) return;
    setFinishingIds(new Set(runIds));
    const outcomes: string[] = [];
    let queued = 0;
    let failed = 0;
    const pausedOn = new Set<string>();
    const ranOn = new Map<string, string>();
    try {
      for (const runId of runIds) {
        const run = allRuns.find((item) => item.run_id === runId);
        const target = run ? resumeTarget(run) : null;
        if (!target) { failed++; outcomes.push(`${runId}: no runner offers to finish it`); continue; }
        try {
          const job = await request<{ id: string; position?: number; deduped?: boolean }>(`api/runs/${encodeURIComponent(runId)}/resume`, { method: "POST" }, target.id);
          queued++;
          ranOn.set(target.name, `${ranOn.get(target.name) ?? ""}${ranOn.has(target.name) ? ", " : ""}${runId}${job.deduped ? " (already queued)" : job.position ? ` (position ${job.position})` : ""}`);
          if (!pausedOn.has(target.id)) {
            try {
              const q = await request<QueueState>(queueReadPath(), undefined, target.id);
              if (q.paused) pausedOn.add(target.id);
            } catch { /* the pause note is best-effort */ }
          }
        } catch (error) {
          failed++;
          outcomes.push(`${target.name}: ${runId}: ${error instanceof Error ? error.message : "could not queue the finish"}`);
        }
      }
      const queuedText = [...ranOn].map(([name, ids]) => `${name}: finish queued for ${ids}`);
      const paused = pausedOn.size ? " A runner's queue is PAUSED: resume it to run these." : "";
      setNotice(
        [...queuedText, ...outcomes].join("; ") + `.${queued ? " Each continues the same conversation and scene with the time it has left; results sync back when it finishes." : ""}${paused}`,
        failed ? "error" : "ok",
      );
      if (queued) setTab("queue");
      await refresh();
    } finally {
      setFinishingIds(new Set());
    }
  }


  // ANIMATE: ask for the animated version of finished runs. Each goes to the runner that made the run (only it holds the
  // scene), pinned to that run, with the same model; a content sync first makes sure that runner knows the variant task.
  // The confirm shows the count and the spend estimate; every disabled state prints its reason (lib/animateRuns).
  const [animatingIds, setAnimatingIds] = useState<ReadonlySet<string>>(new Set());
  const animateStateFor = useCallback((run: FleetRun): AnimateState => {
    const key = runRanOn(run);
    const home = registry.find((runner) => runner.url && keyOf(runner) === key);
    const row = splatFeed?.rows.get(run.run_id);
    return animateState(run, {
      tasks, contestants: contestants.length ? contestants : null, down: listDown,
      home: home ? { id: home.id, name: runnerLabel(home), local: isLoopbackUrl(home.url) } : null,
      facts: row ? { blank: row.statusStage === "blank", hasBlend: row.hasBlend } : null,
    });
  }, [runRanOn, registry, keyOf, splatFeed, tasks, contestants, listDown]);
  async function animateRuns(runIds: string[]) {
    const picked = runIds.map((id) => allRuns.find((item) => item.run_id === id)).filter((run): run is FleetRun => !!run);
    const items: AnimateItem[] = [];
    const skipped: { run: FleetRun; reason: string }[] = [];
    for (const run of picked) {
      const state = animateStateFor(run);
      if (state.kind === "eligible") items.push({ run, state });
      else if (state.kind === "blocked") skipped.push({ run, reason: state.reason });
    }
    if (!items.length) { setNotice(skipped.length ? `Nothing to animate: ${skipped.map((s) => s.reason).join("; ")}.` : "Nothing to animate.", "error"); return; }
    const estimate = estimateSelection(new Set(items.map((item) => pairKey(item.state.task, item.state.contestant))), spendHistory, priceForSlug);
    if (!window.confirm(animateConfirmText(items, skipped, estimate))) return;
    setAnimatingIds(new Set(items.map((item) => item.run.run_id)));
    const outcomes: string[] = [];
    let queued = 0;
    let failed = 0;
    try {
      for (const { target, items: part } of animateByTarget(items).values()) {
        try { await syncContent(target.id); }
        catch (error) { failed += part.length; outcomes.push(`${target.name}: content sync failed, nothing queued (${error instanceof Error ? error.message : "no answer"})`); continue; }
        let ok = 0;
        for (const item of part) {
          try {
            await request<{ id: string }>("api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(animateRequestBody(item.state)) }, target.id);
            ok++; queued++;
          } catch (error) {
            failed++;
            outcomes.push(`${target.name}: ${item.run.run_id}: ${error instanceof Error ? error.message : "could not queue the animation"}`);
          }
        }
        if (ok) outcomes.unshift(`${target.name}: ${ok} animation${ok === 1 ? "" : "s"} queued`);
      }
      setNotice(`${outcomes.join("; ")}.${queued ? " Each opens a copy of its source scene; results sync back when it finishes." : ""}`, failed ? "error" : "ok");
      if (queued) setTab("queue");
      await refresh();
    } finally { setAnimatingIds(new Set()); }
  }
  // animateRuns/openRun are new functions every render and read the latest state; the api calls them through this ref.
  const animateActions = useRef<{ animate: (ids: string[]) => Promise<void>; open: (id: string, runnerId?: string) => Promise<void> }>({ animate: animateRuns, open: openRun });
  animateActions.current = { animate: animateRuns, open: openRun };
  const animateApi = useMemo<AnimateApi>(() => {
    const bySource = animatedVersionsBySource(allRuns);
    return {
      stateOf: animateStateFor, onAnimate: (ids) => void animateActions.current.animate(ids), queuing: animatingIds,
      versionsOf: (id) => bySource.get(id) ?? [], runById: (id) => allRuns.find((run) => run.run_id === id),
      onOpen: (id, runnerId) => void animateActions.current.open(id, runnerId),
    };
  }, [allRuns, animateStateFor, animatingIds]);

  async function deleteRuns(runIds: string[]) {
    if (!runIds.length) return;
    if (!window.confirm(`Permanently delete ${runIds.length} selected run${runIds.length === 1 ? "" : "s"}?\n\nThis removes all metrics, renders, videos, orbits, and 3D scenes for those runs.`)) return;
    try {
      // In ALL RUNNERS the selection can span runners: one batch per runner holding them.
      const byRunner = new Map<string, string[]>();
      for (const id of runIds) {
        const owner = allRuns.find((item) => item.run_id === id)?.runner_id ?? "";
        byRunner.set(owner, [...(byRunner.get(owner) ?? []), id]);
      }
      const result = { deleted: [] as string[], errors: {} as Record<string, string> };
      for (const [owner, ids] of byRunner) {
        const part = await request<{ deleted: string[]; errors: Record<string, string> }>("api/runs/delete-batch", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run_ids: ids }),
        }, owner);
        result.deleted.push(...part.deleted);
        Object.assign(result.errors, part.errors);
      }
      const deleted = new Set(result.deleted);
      setAllRuns((list) => list.filter((item) => !deleted.has(item.run_id)));
      setDetail((item) => item && deleted.has(item.run_id) ? null : item);
      const failures = Object.entries(result.errors).map(([id, reason]) => `${id}: ${reason}`);
      setNotice(`Deleted ${deleted.size} run${deleted.size === 1 ? "" : "s"}${failures.length ? `; not deleted — ${failures.join("; ")}` : ""}.`, failures.length ? "error" : "ok");
      await refresh();
    } catch (error) { fail(error, "Could not delete selected runs"); }
  }

  // SYNC NOW kicks the background run-sync engine and returns at once; progress shows in the sync
  // strip. This hits the controller's own route (not the runner proxy), so it uses a direct fetch.
  async function syncNow() {
    setSyncing(true); setNotice(null);
    try {
      const response = await fetch("/api/dev/run-sync", { method: "POST", headers: DEV_WRITE_HEADERS, cache: "no-store" });
      let body: unknown = null;
      if ((response.headers.get("content-type") || "").includes("json")) body = await response.json();
      if (!response.ok) throw new Error(apiError(body, `Sync failed (${response.status})`));
      const kicked = (body as { kicked?: boolean } | null)?.kicked;
      setNotice(kicked === false ? "Run sync is off for this checkout (not the primary runs/ folder)." : "Sync started — watch the strip for progress.");
    } catch (error) {
      fail(error, "Could not start sync");
    } finally { setSyncing(false); }
  }

  return (
    <AnimatedTasksContext.Provider value={animatedTasks}>
    <VideoTasksContext.Provider value={videoTasks}>
    <div className={`${styles.workspace} ${tab === "run" ? styles.runTab : ""}`}>
      <div className={styles.topbar}>
        <div className={styles.topTitle}>
          <strong>EVAL LAB</strong>
          {systemPrompt && <a href="/dev/system-prompt" title="System prompt the runs use">SYSTEM {systemPrompt.id}@{systemPrompt.version}{systemPrompt.categories?.map((item) => ` · ${item.category}@${item.version}`).join("")}</a>}
        </div>
        <div className={styles.topActions}><RunnerConnectionPanel onConnected={() => void refresh()} /><button className="bl-btn" onClick={() => void refresh()}>REFRESH</button></div>
      </div>

      {offline && <div className={styles.offline}><b>RUNNER OFFLINE.</b> {offline}<code>Open RUNNER CONNECTION above, then save and test the runner URL and token.</code></div>}
      <LocalConsoleStaleNotice />
      <RunnerFleetStrip onContentSynced={() => void refresh()} onStatus={setFleet} />
      {notice && (
        <div className={`${styles.notice} ${notice.tone === "error" ? styles.noticeError : ""}`} role={notice.tone === "error" ? "alert" : "status"}>
          <b>{notice.tone === "error" ? "FAILED" : "DONE"}</b><span>{notice.text}</span><button aria-label="Dismiss" onClick={() => setNotice(null)}>×</button>
        </div>
      )}

      <RunnerBar
        options={runnerOptions}
        value={runnerFilter}
        onChange={setRunnerFilter}
        groups={registry.map((runner) => ({ key: keyOf(runner), id: runner.id, ...(queues[runner.id] ?? { state: null, error: null }), loading: !(runner.id in queues) }))}
        activeKey={(() => { const active = registry.find((runner) => runner.id === activeRunnerId); return active ? keyOf(active) : null; })()}
        activeName={activeRunnerName}
        batchLine={liveBatch ? `Batch ${liveBatch.progress.done + liveBatch.progress.failed}/${liveBatch.progress.total} done · ETA ${formatEta(liveBatch.progress.etaS)}` : null}
      />

      <div className={styles.tabs} role="tablist">
        {(["run", "queue", "models", "results", "runs"] as Tab[]).map((item) => (
          <button key={item} className={tab === item ? styles.activeTab : ""} onClick={() => setTab(item)}>
            {item.toUpperCase()}{item === "queue" && queuePaused ? ` (${queuePendingCount} PAUSED)` : item === "queue" && queueJobs > 0 ? ` (${queueJobs})` : ""}
          </button>
        ))}
      </div>

      {tab === "run" && (
        <section
          className={`${styles.panel} ${styles.runPanel} ${fullscreen ? styles.fullscreenPanel : ""}`}
          {...(fullscreen ? { role: "dialog" as const, "aria-modal": true, "aria-label": "Model × task matrix, full screen" } : {})}
        >
          <div className={`${styles.panelHead} ${styles.runHead}`}>
            <div><h2>MODEL × TASK MATRIX</h2><p>Click cells to pick pairs; a header checkbox picks its whole row or column. <b>⊂</b> adds a model or task to the scope, so headers and SELECT ALL act only inside it (shift-click a checkbox does the same).</p></div>
            <div className={styles.panelHeadActions}>
              <button
                type="button"
                className="bl-btn"
                aria-pressed={fullscreen}
                onClick={() => setFullscreen((v) => !v)}
              >{fullscreen ? "EXIT FULL SCREEN (ESC)" : "FULL SCREEN"}</button>
            </div>
          </div>
          <div className={styles.modeRow}>
            <span className={styles.filterGroup} role="group" aria-label="Run mode">
              <b>MODE</b>
              {RUN_MODES.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`${styles.filterChip} ${item === mode ? styles.filterChipOn : ""}`}
                  aria-pressed={item === mode}
                  onClick={() => changeMode(item)}
                >{MODE_LABELS[item]}</button>
              ))}
            </span>
            <span className={styles.legend}>
              <span><i className={styles.swDone} />has successful run</span>
              <span><i className={styles.swFailed} />failed last run</span>
              <span><i className={styles.swOutdated} />outdated prompt — rerun</span>
              <span><i className={styles.swActive} />queued / running</span>
              <span><i className={styles.swNever} />never run</span>
              <span><i className={styles.swSel} />selected</span>
              <span><i className={styles.swNa} />N/A</span>
            </span>
            {active && (
              <span className={styles.scopeTag}>
                SCOPE: {scope.models.size ? `${inScopeModels.length} model${inScopeModels.length === 1 ? "" : "s"}` : "all models"}
                {" · "}
                {scope.tasks.size ? `${inScopeTasks.length} task${inScopeTasks.length === 1 ? "" : "s"}` : "all tasks"}
                <button type="button" onClick={() => setScope(emptyScope())}>CLEAR SCOPE</button>
              </span>
            )}
          </div>
          <div className={styles.filterRow} role="group" aria-label="Task filters">
            <span className={styles.filterTitle}>TASK FILTERS</span>
            <span className={styles.filterGroup}>
              <b>DIFF</b>
              {[1, 2, 3, 4, 5].map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`${styles.filterChip} ${taskFilter.difficulties.has(d) ? styles.filterChipOn : ""}`}
                  aria-pressed={taskFilter.difficulties.has(d)}
                  onClick={() => setTaskFilter((f) => toggleFilterDifficulty(f, d))}
                >{d}</button>
              ))}
            </span>
            <span className={styles.filterGroup}>
              <b>RIGID</b>
              {[1, 2, 3, 4, 5].map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`${styles.filterChip} ${taskFilter.rigidities.has(r) ? styles.filterChipOn : ""}`}
                  aria-pressed={taskFilter.rigidities.has(r)}
                  onClick={() => setTaskFilter((f) => toggleFilterRigidity(f, r))}
                >{r}</button>
              ))}
            </span>
            <span className={styles.filterGroup}>
              <b>TYPE</b>
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`${styles.filterChip} ${taskFilter.categories.has(cat) ? styles.filterChipOn : ""}`}
                  aria-pressed={taskFilter.categories.has(cat)}
                  onClick={() => setTaskFilter((f) => toggleFilterCategory(f, cat))}
                >{cat}</button>
              ))}
            </span>
            <span className={styles.filterGroup}>
              <button
                type="button"
                className={`${styles.filterChip} ${taskFilter.showRetired ? styles.filterChipOn : ""}`}
                aria-pressed={taskFilter.showRetired}
                title="Show archived and calibration tasks in the matrix"
                onClick={() => setTaskFilter(toggleShowRetired)}
              >SHOW ARCHIVED / CALIBRATION</button>
              {tasks.filter((task) => task.variant).length > 0 && <button
                type="button"
                className={`${styles.filterChip} ${taskFilter.showVariants ? styles.filterChipOn : ""}`}
                aria-pressed={taskFilter.showVariants}
                title="Show the generated animated version of each task as its own column. A variant starts from a finished run of its base task by the same model, so it can be queued only with that base selected, or where such a run exists."
                onClick={() => setTaskFilter(toggleShowVariants)}
              >ANIMATED VARIANTS ({tasks.filter((task) => task.variant).length})</button>}
            </span>
            {filterActive && <button type="button" className={styles.clearFilters} onClick={() => setTaskFilter(emptyTaskFilter())}>CLEAR FILTERS</button>}
            <span className={styles.filterCount}>{visibleTasks.length}/{taskFilter.showVariants ? tasks.length : tasks.length - tasks.filter((task) => task.variant).length} tasks shown</span>

          </div>
          {fleetNotice && <div className={styles.fleetNotice}>{fleetNotice}</div>}
          <div className={styles.matrixWrap}>
            {visibleTasks.length === 0 ? (
              <div className={styles.matrixEmpty}>
                {offline ? (
                  <>Console unreachable — {offline}. Start the runner, then <button type="button" onClick={() => void refresh()}>RETRY</button>.</>
                ) : tasks.length === 0 ? (
                  <>No tasks found in the console.</>
                ) : (
                  <>No tasks match the filters. <button type="button" onClick={() => setTaskFilter(emptyTaskFilter())}>CLEAR FILTERS</button></>
                )}
              </div>
            ) : (
            <table className={styles.matrix}>
              <thead>
                <tr>
                  <th className={styles.corner}>
                    <div className={styles.cornerInner}>
                      <TriCheckbox
                        state={allState(selection, inScopeTasks, inScopeModels, isBlocked)}
                        label="Select all in-scope pairs"
                        onChange={(on) => (on ? selectAllInScope() : clearInScope())}
                      />
                      <span className={styles.cornerLabel}>MODEL \ EVAL<small>done {fmtCost(visibleDoneCost)}</small></span>
                    </div>
                  </th>
                  {visibleTasks.map((task) => {
                    const supported = taskSupportsMode(task, mode);
                    const state = supported ? columnState(selection, task.id, inScopeModels, isBlocked) : "none";
                    const inScope = scope.tasks.size > 0 && scope.tasks.has(task.id);
                    const taskDoneCost = contestants.reduce(
                      (total, contestant) => total + (doneCosts.get(pairKey(task.id, contestant.slug)) || 0),
                      0,
                    );
                    return (
                      <th key={task.id} className={`${styles.taskHead} ${taskMuted(task.id) ? styles.muted : ""} ${inScope ? styles.scoped : ""}`} title={`${task.title} — ${task.id}@${task.prompt_version || "v1"}\nClick checkbox: toggle column (in-scope models) · ⊂ button: scope this task`}>
                        <div className={styles.taskHeadTop}>
                          <TriCheckbox
                            state={state}
                            label={`Toggle task ${task.title}`}
                            disabled={!supported}
                            onChange={(on) => setSelection((s) => scopedSetColumn(s, task.id, scope, contestantSlugs, on))}
                            onShift={() => setScope((s) => toggleScopeTask(s, task.id))}
                          />
                          <button
                            type="button"
                            className={`${styles.scopeBtn} ${inScope ? styles.scopeBtnOn : ""}`}
                            aria-pressed={inScope}
                            title={inScope ? "Remove this task from the scope" : "Add this task to the scope"}
                            onClick={() => setScope((s) => toggleScopeTask(s, task.id))}
                          >⊂</button>
                        </div>
                        <span className={styles.taskHeadText}>{task.title} <TaskAnimIcon task={task.id} /><small>{task.status && task.status !== "active" ? `${task.status} · ` : ""}{task.prompt_version || "v1"} · d{task.difficulty}/r{task.rigidity} · done {fmtCost(taskDoneCost)}</small></span>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>{contestants.map((c) => {
                const state = rowState(selection, c.slug, inScopeTasks, isBlocked);
                const rowMuted = modelMuted(c.slug);
                const modelInScope = scope.models.has(c.slug);
                const rowEst = estimate.perModelUsd.get(c.slug);
                const modelDoneCost = visibleTasks.reduce(
                  (total, task) => total + (
                    taskSupportsMode(task, mode) ? doneCosts.get(pairKey(task.id, c.slug)) || 0 : 0
                  ),
                  0,
                );
                return (
                  <tr key={c.slug} className={rowMuted ? styles.muted : ""}>
                    <th className={styles.modelCol}>
                      <div className={styles.modelColInner}>
                        <TriCheckbox
                          state={state}
                          label={`Toggle model ${c.slug}`}
                          disabled={inScopeTasks.length === 0}
                          onChange={(on) => setSelection((s) => scopedSetRow(s, c.slug, scope, visibleSupportedTaskIds, on))}
                          onShift={() => setScope((s) => toggleScopeModel(s, c.slug))}
                        />
                        <span
                          className={styles.modelColText}
                          title={`${c.slug} — ${fmtCost(modelDoneCost)} spent on visible Done evals${rowEst != null ? ` · est. ${formatEstUsd(rowEst)} for selected runs` : ""}`}
                        ><b>{c.slug}</b><small>done {fmtCost(modelDoneCost)}</small></span>
                        <button
                          type="button"
                          className={`${styles.scopeBtn} ${modelInScope ? styles.scopeBtnOn : ""}`}
                          aria-pressed={modelInScope}
                          title={modelInScope ? "Remove this model from the scope" : "Add this model to the scope"}
                          onClick={() => setScope((s) => toggleScopeModel(s, c.slug))}
                        >⊂</button>
                      </div>
                    </th>
                    {visibleTasks.map((task) => {
                      const key = pairKey(task.id, c.slug);
                      // Row-level mute is applied on the <tr>; only add column
                      // mute here so an out-of-scope model row isn't dimmed twice.
                      const cellMuted = !rowMuted && taskMuted(task.id);
                      if (!taskSupportsMode(task, mode)) {
                        return (
                          <td key={task.id} className={`${styles.cell} ${cellMuted ? styles.muted : ""}`}>
                            <span
                              className={`${styles.cellBtn} ${styles.stNa}`}
                              title={`${task.id} does not support ${MODE_LABELS[mode]} mode`}
                              aria-disabled="true"
                            >
                              <span className={styles.cellGlyph}>·</span>
                              <span className={styles.cellCount}>N/A</span>
                            </span>
                          </td>
                        );
                      }
                      const variantBlock = task.variant ? variantPairBlock(task.id, c.slug, selection, variantCtx) : null;
                      if (variantBlock) {
                        return (
                          <td key={task.id} className={`${styles.cell} ${cellMuted ? styles.muted : ""}`}>
                            <span className={`${styles.cellBtn} ${styles.stNa}`} title={`${c.slug} × ${task.id}: ${variantBlock}`} aria-disabled="true" data-testid="variant-blocked">
                              <span className={styles.cellGlyph}>·</span>
                              <span className={styles.cellCount}>NO SOURCE</span>
                            </span>
                          </td>
                        );
                      }
                      const cell = matrix.get(key);
                      const history = cellHistory(cell);
                      const cellActive = activeKeys.has(key);
                      const selected = selection.has(key);
                      const stateClass = cellActive ? styles.stActive
                        : history === "done" ? styles.stDone
                        : history === "failed" ? styles.stFailed
                        : history === "outdated" ? styles.stOutdated
                        : styles.stNever;
                      const glyph = cellActive ? "▶" : history === "done" ? "✓" : history === "failed" ? "✕" : history === "outdated" ? "↻" : "";
                      const label = cellActive ? "queued or running"
                        : history === "outdated" ? `outdated ${cell?.latest_prompt_version || "v1"}; latest is ${task.prompt_version || "v1"}`
                        : cell ? (cell.latest_status || "run") : "not run";
                      const cellDoneCost = doneCosts.get(key);
                      const currentTotal = cell?.current_total ?? cell?.total ?? 0;
                      return (
                        <td key={task.id} className={`${styles.cell} ${cellMuted ? styles.muted : ""}`}>
                          <button
                            type="button"
                            aria-pressed={selected}
                            className={`${styles.cellBtn} ${stateClass} ${selected ? styles.selected : ""}`}
                            title={`${c.slug} × ${task.id}@${task.prompt_version || "v1"} — ${label}${cell ? ` · ${currentTotal} current / ${cell.total} total run(s)` : ""}${history === "done" ? ` · Done cost ${fmtCost(cellDoneCost ?? null)}` : ""}${selected ? " (selected)" : ""}`}
                            onClick={() => setSelection((s) => togglePair(s, task.id, c.slug))}
                          >
                            {selected && <span className={styles.selBadge}>✓</span>}
                            <span className={styles.cellGlyph}>{glyph}</span>
                            <span className={styles.cellCount}>{cell ? history === "outdated" ? `${cell.latest_prompt_version || "v1"}→${task.prompt_version || "v1"}` : `${currentSuccessful(cell)}/${currentTotal}` : "—"}</span>
                            {history === "done" && <span className={styles.cellCost}>{fmtCost(cellDoneCost ?? null)}</span>}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}</tbody>
            </table>
            )}
          </div>
          {spendGate.pairs > 0 && (
            <div className={styles.spendBlock} role="alert" data-testid="spend-block">
              <b>{spendGate.all ? "NEW RUNS BLOCKED" : `${spendGate.pairs} OF ${eligibleSelection.size} RUNS BLOCKED`}</b>
              <span>{spendGate.reasons.join("; ")}. Running jobs are not stopped.{spendGate.all ? "" : " QUEUE asks first, then skips the blocked models."}</span>
              <button type="button" className="bl-btn" onClick={() => window.dispatchEvent(new CustomEvent("bench:open-runner-connection"))}>CHANGE ALLOWANCE (RUNNER CONNECTION)</button>
            </div>
          )}
          <div className={styles.actions}>
            <button className="bl-btn" disabled={visibleSupportedTaskIds.length === 0} onClick={selectAllInScope}>SELECT ALL{active ? " (SCOPE)" : ""}</button>
            <button className="bl-btn" disabled={visibleSupportedTaskIds.length === 0} onClick={selectUnrunInScope}>SELECT UNRUN{active ? " (SCOPE)" : ""}</button>
            <button className="bl-btn" disabled={selection.size === 0} onClick={() => setSelection(new Set())}>CLEAR</button>
            <span className={styles.spacer} />
            <div className={styles.launchGroup}>
            <span className={styles.count}>
              <span>{counts.requested} selected · <b>{counts.eligible} eligible</b>{skipCompleted && (counts.successful + counts.active) > 0 ? ` · ${counts.successful} complete · ${counts.active} active` : ""}{counts.eligible > 0 ? <> · est. <b>{estTotal}</b> total{estimate.unknownPairs > 0 ? ` (+${estimate.unknownPairs} unpriced)` : ""}</> : ""}</span>
              {counts.eligible > 0 && estimate.perModelUsd.size > 0 && <small className={styles.estBreakdown}>{estBreakdown}</small>}
            </span>
            <label className={styles.skip}><input type="checkbox" checked={skipCompleted} onChange={(e) => setSkipCompleted(e.target.checked)} /> Skip successful pairs</label>
            <span className={styles.launch}>
              {pickableRunners.length > 1 && (
                <span className={styles.targetPick} role="group" aria-label="Run on">
                  <b>RUN ON</b>
                  {pickableRunners.map((runner) => (
                    <button
                      key={runner.id}
                      type="button"
                      aria-pressed={targets.includes(runner.id)}
                      className={targets.includes(runner.id) ? styles.targetOn : undefined}
                      onClick={() => toggleTarget(runner.id)}
                      title={targets.includes(runner.id) && targets.length === 1 ? "At least one runner stays chosen" : undefined}
                    >{runnerLabel(runner)}</button>
                  ))}
                </span>
              )}
              <button className="bl-btn hot" disabled={busy || counts.eligible === 0 || spendGate.all} onClick={() => void (distributed ? launchDistributed() : launch())} title={spendGate.all ? spendGate.reasons.join("; ") : estTooltip}>{busy ? "QUEUING…" : spendGate.all ? "BLOCKED · MONTHLY ALLOWANCE REACHED" : distributed
                ? `QUEUE ${counts.eligible} RUN${counts.eligible === 1 ? "" : "S"} ACROSS ${launchTargets.map(runnerLabel).join(" + ").toUpperCase()}${counts.eligible > 0 ? ` · est. ${estTotal}` : ""}`
                : `QUEUE ${counts.eligible} RUN${counts.eligible === 1 ? "" : "S"}${counts.eligible > 0 ? ` · est. ${estTotal}` : ""}`}</button>
              <small>{distributed ? <>split by estimated time, each run on one runner</> : <>on <b>{targetName ?? "the active runner"}</b></>}</small>
            </span>
            </div>
          </div>
        </section>
      )}

      {tab === "queue" && <QueuePanel
        balanceSlot={pickableRunners.length > 1 ? <BalanceBar auto={autoBalanceAll} onAuto={changeAutoBalanceAll} onRebalance={() => void rebalanceOnce(true, "all")} rebalancing={rebalancing} note={rebalanceNote} /> : null}
        spreadOpen={spreadFor}
        onSpread={(g) => openSpread(g.runner.id)}
        renderSpread={(g) => <SpreadPanel key={g.runner.id} group={g} runners={spreadRunners} durationOf={durationOf} routeOf={routeOf} busy={moving} onClose={() => setSpreadFor(null)} onConfirm={(moves) => void runManualMoves(moves, `Spread ${g.label}`).then(() => setSpreadFor(null))} />}
        moveTargets={(g) => spreadRunners.filter((r) => r.reachable && r.id !== g.runner.id).map((r) => ({ id: r.id, label: r.label }))}
        onMove={(g, job, to) => void moveOne(job, g.runner.id, to)}
        moving={moving}
        batchSlot={shownBatch ? <BatchPanel view={shownBatch} labelOf={labelOfId} keyOfId={(id) => { const runner = registry.find((entry) => entry.id === id); return runner ? keyOf(runner) : id; }} auto={autoRebalance} onAuto={changeAutoRebalance} onRebalance={() => void rebalanceOnce(true, "batch")} rebalancing={rebalancing} note={rebalanceNote} onDismiss={() => saveBatches((list) => list.filter((entry) => entry.id !== shownBatch.batch.id))} /> : null} groups={queueGroups} filterLabel={labelFor(runnerFilter)} filtered={runnerFilter !== ALL_RUNNERS} onShowAll={() => setRunnerFilter(ALL_RUNNERS)} onClear={(g) => void clearPending(g.runner.id, g.label, g.state)} onPause={(g) => void pauseQueue(g.runner.id, g.label)} onResume={(g) => void resumeQueue(g.runner.id, g.label)} onCancel={(g) => void cancelCurrent(g.runner.id, g.label, g.state)} onRemove={(g, job) => void removePending(job, g.runner.id, g.label)} onAllRecent={showAllRecent} />}
      {tab === "models" && <ModelsPanel listSource={modelsListSource(fleet, activeRunnerId)} contestants={contestants} cells={cells} onChanged={refresh} onNotice={setNotice} />}
      {tab === "results" && <ResultsPanel runs={runs} spendRuns={spendRuns} spendExtra={spendExtra} keySlots={keySlots} tasks={tasks} ranOn={runRanOn} labelFor={labelFor} filterLabel={runnerFilter === ALL_RUNNERS ? null : labelFor(runnerFilter)} total={allRuns.length} notice={listDown.length ? `Unreachable: ${listDown.join(", ")} — their runs are missing here.` : null} onOpen={(id, runnerId) => void openRun(id, runnerId)} onPublish={(run, value) => void setPublished(run, value)} onDelete={(run) => void deleteRun(run)} onDeleteSelected={(ids) => void deleteRuns(ids)} onOptimizeSelected={(ids) => void optimizeGlb(ids)} splatState={splatStateFor} deliverableOf={(run) => splatFeed?.rows.get(run.run_id)?.deliverable ?? null} splatTarget={(run) => splatTargetFor(run).name} splatOn={splatOn} splatRemotes={splatRemotes} onSplatOn={chooseSplatOn} onMakeSplats={(ids, ask) => void makeSplats(ids, ask)} splatQueuing={splatQueuing} onFinish={(ids) => void finishRuns(ids)} finishingIds={finishingIds} animate={animateApi} onSync={() => void syncNow()} syncing={syncing} onSynced={() => void refresh()} backfillRunners={queueGroups.map((group) => ({ id: group.runner.id, label: group.label, remote: !!group.runner.url && !isLoopbackUrl(group.runner.url) }))} />}
      {/* RESULTS acts on the connected runner's runs (publish/delete); RUNS is the
          cross-source inventory — local + remote merged, with drift and coverage. */}
      {tab === "runs" && <RunsPanel runnerFilter={runnerFilter} labelFor={labelFor} />}

      {detail && <RunOverlay detail={detail} animate={animateApi} onFinish={allRuns.some((item) => item.run_id === detail.run_id && resumeTarget(item)) ? () => void finishRuns([detail.run_id]) : undefined} finishing={finishingIds.has(detail.run_id)} finishBlocked={(() => { const item = allRuns.find((entry) => entry.run_id === detail.run_id); return item ? unfinishableReason(item) : null; })()} splatRow={splatFeed?.rows.get(detail.run_id)} taskDeliverable={evalTaskDeliverable(tasks.find((task) => task.id === detail.metrics.task))} onClose={() => setDetail(null)} onPublish={(value) => void setPublished(detail, value)} onDelete={() => void deleteRun(detail)} />}
    </div>
    </VideoTasksContext.Provider>
    </AnimatedTasksContext.Provider>
  );
}

// A checkbox that can render the indeterminate ("some selected") state, which
// React only exposes through the DOM node. `onChange(on)` reports the intended
// next state: checking selects the whole row/column, unchecking clears it.
function TriCheckbox({ state, label, onChange, onShift, disabled = false }: {
  state: TriState;
  label: string;
  onChange: (on: boolean) => void;
  onShift?: () => void;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label={label}
      checked={state === "all"}
      disabled={disabled}
      // Shift-click scopes instead of selecting; preventDefault stops the toggle
      // (and the change event) so the two gestures never both fire.
      onClick={onShift ? (e) => { if (e.shiftKey) { e.preventDefault(); onShift(); } } : undefined}
      onChange={() => onChange(state !== "all")}
    />
  );
}

type QueueGroup = {
  runner: RegistryRunner;
  key: string;
  label: string;
  /** The runner launches go to. */
  active: boolean;
  state: QueueState | null;
  error: string | null;
  loading: boolean;
};

/** Finished jobs listed per runner before SHOW ALL; a long history buried the other runners. */
const RECENT_SHOWN = 5;

/** Short state for a runner: what the bar and each queue group say about it. */
function queueSummary(group: { state: QueueState | null; error: string | null; loading: boolean }): string {
  if (group.loading) return "checking…";
  if (!group.state) return "unreachable";
  const { running, pending } = group.state.counts;
  const parts = [running ? `${running} running` : null, pending ? `${pending} pending` : null].filter(Boolean);
  const paused = group.state.paused ? (group.state.paused.after_current ? "pausing" : "paused") : null;
  return [parts.join(" · ") || "idle", paused].filter(Boolean).join(" · ");
}

/** RUNNER filter, always on screen: every runner with its live state; the chosen one applies to every tab. */
function RunnerBar({ options, value, onChange, groups, activeKey, activeName, batchLine }: {
  options: { key: string; label: string }[];
  value: string;
  onChange: (key: string) => void;
  groups: { key: string; id: string; state: QueueState | null; error: string | null; loading: boolean }[];
  activeKey: string | null;
  activeName: string | null;
  /** A distributed batch in flight, summed up wherever the operator is. */
  batchLine?: string | null;
}) {
  if (options.length <= 1) return null;
  const chosen = options.find((option) => option.key === value) ?? options[0];
  return (
    <div className={styles.runnerBar} role="group" aria-label="Runner filter">
      <b>RUNNER</b>
      {options.map((option) => {
        const mine = groups.filter((group) => option.key === ALL_RUNNERS || group.key === option.key);
        const down = mine.length > 0 && mine.every((group) => !group.loading && !group.state);
        const status = option.key === ALL_RUNNERS
          ? `${mine.reduce((n, g) => n + (g.state ? g.state.counts.running : 0), 0)} running · ${mine.reduce((n, g) => n + (g.state ? g.state.counts.pending : 0), 0)} pending`
          : mine.length ? mine.map(queueSummary).join(" / ") : "runs on disk";
        return (
          <button
            key={option.key}
            type="button"
            aria-pressed={option.key === chosen.key}
            className={`${styles.runnerOption} ${option.key === chosen.key ? styles.runnerOptionOn : ""} ${down ? styles.runnerOptionDown : ""}`}
            onClick={() => onChange(option.key)}
            title={mine.find((group) => group.error)?.error ?? undefined}
          >
            <span>{option.label}{option.key === activeKey ? " · launch target" : ""}</span>
            <small>{status}</small>
          </button>
        );
      })}
      {batchLine && <span className={styles.runnerBarBatch}>{batchLine}</span>}
      <span className={styles.runnerBarNote}>Showing <b>{chosen.key === ALL_RUNNERS ? "every runner" : chosen.label}</b> on every tab. New runs go to <b>{activeName ?? "the active runner"}</b>.</span>
    </div>
  );
}

/** A distributed launch as one unit: totals, ETA, each runner's share, and the rebalance controls. */
function BatchPanel({ view, labelOf, keyOfId, auto, onAuto, onRebalance, rebalancing, note, onDismiss }: {
  view: { batch: DistributedBatch; progress: BatchProgress; live: boolean };
  labelOf: (id: string) => string;
  keyOfId: (id: string) => string;
  auto: boolean;
  onAuto: (on: boolean) => void;
  onRebalance: () => void;
  rebalancing: boolean;
  note: string | null;
  onDismiss: () => void;
}) {
  const { batch, progress, live } = view;
  const launched = new Date(batch.createdIso);
  const pct = (n: number, of: number) => `${of ? (n / of) * 100 : 0}%`;
  return <div className={styles.batch} role="region" aria-label="Distributed batch">
    <div className={styles.queueGroupHead}>
      <div><b className={styles.batchTitle}>DISTRIBUTED BATCH</b><span>{progress.total} runs across {batch.runners.map(labelOf).join(" + ")} · {displayMode(batch.mode)} · launched {launched.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span></div>
      <div className={styles.queueActions}>
        <label className={styles.skip}><input type="checkbox" checked={auto} onChange={(event) => onAuto(event.target.checked)} /> Auto-rebalance while this page is open</label>
        <button className="bl-btn" disabled={rebalancing || !live} onClick={onRebalance}>{rebalancing ? "REBALANCING…" : "REBALANCE NOW"}</button>
        {!live && <button className="bl-btn" onClick={onDismiss}>DISMISS</button>}
      </div>
    </div>
    <p className={styles.batchTotals}>
      <b>{progress.done} done</b>{progress.failed ? ` · ${progress.failed} failed` : ""} · {progress.running} running · {progress.pending} waiting
      {progress.lost ? <span className={styles.idleWarn}> · {progress.lost} not found on its runner (removed by hand?)</span> : null}
      {" · "}{live ? <>ETA <b>{formatEta(progress.etaS)}</b></> : <b>finished</b>}
    </p>
    <div className={styles.batchRows}>
      {progress.perRunner.map((row) => {
        const total = row.done + row.failed + row.running + row.pending;
        return <div className={styles.batchRow} key={row.runnerId}>
          <RunnerChip runnerKey={keyOfId(row.runnerId)} label={labelOf(row.runnerId)} title={`${labelOf(row.runnerId)}'s share of the batch`} />
          <div className={styles.batchBar} role="meter" aria-valuemin={0} aria-valuemax={total} aria-valuenow={row.done + row.failed} aria-label={`${labelOf(row.runnerId)} batch progress`}>
            <i className={styles.batchDone} style={{ width: pct(row.done, total) }} />
            <i className={styles.batchFailed} style={{ width: pct(row.failed, total) }} />
            <i className={styles.batchRunning} style={{ width: pct(row.running, total) }} />
          </div>
          <span>{row.done + row.failed}/{total} · {row.running} running · {row.pending} waiting{row.pending || row.running ? ` · ${formatEta(row.etaS)}` : ""}</span>
        </div>;
      })}
    </div>
    <small className={styles.batchNote}>Rebalance moves a waiting run of this batch to an idle runner: it is queued there first, then taken off the busy one, so nothing is lost or doubled. Running jobs, chained steps, other job types and paused runners are never touched.{note ? <> <b>Last:</b> {note}</> : null}</small>
  </div>;
}

function QueuePanel({ batchSlot, balanceSlot, spreadOpen, renderSpread, onSpread, moveTargets, onMove, moving, groups, filterLabel, filtered, onShowAll, onClear, onPause, onResume, onCancel, onRemove, onAllRecent }: {
  /** The distributed batch, shown as one unit above the per-runner queues. */
  batchSlot?: ReactNode;
  /** Balancing across runners: auto switch and REBALANCE NOW, shown with two or more runners. */
  balanceSlot?: ReactNode;
  /** Runner id whose SPREAD PENDING preview is open. */
  spreadOpen?: string | null;
  renderSpread?: (group: QueueGroup) => ReactNode;
  onSpread?: (group: QueueGroup) => void;
  /** Other reachable runners a waiting eval of this group may move to. */
  moveTargets?: (group: QueueGroup) => { id: string; label: string }[];
  onMove?: (group: QueueGroup, job: QueueJob, to: string) => void;
  moving?: boolean;
  groups: QueueGroup[];
  filterLabel: string;
  filtered: boolean;
  onShowAll: () => void;
  onClear: (group: QueueGroup) => void;
  onPause: (group: QueueGroup) => void;
  onResume: (group: QueueGroup) => void;
  onCancel: (group: QueueGroup) => void;
  onRemove: (group: QueueGroup, job: QueueJob) => void;
  /** SHOW ALL on a runner's RECENT list: its reads then carry every finished job. */
  onAllRecent?: (group: QueueGroup, on: boolean) => void;
}) {
  return <section className={styles.panel}>
    <div className={styles.panelHead}><div><h2>QUEUES</h2><p>Each runner runs <b>one Blender job at a time</b> from its own queue: evals, splats and renders take turns and never run together on one runner. A queued eval stops a running splat job, which goes back in the queue and resumes from the stages it finished. Small CPU jobs (GLB optimize) run beside them. Pause lets the active job finish; STOP CURRENT interrupts only that job. {filtered ? <>Showing {filterLabel} only. <button type="button" className={styles.linkBtn} onClick={onShowAll}>SHOW ALL RUNNERS</button></> : null}</p></div></div>
    <QuietHoursPanel />
    {balanceSlot}
    {batchSlot}
    {groups.length === 0 && <p className={styles.emptyState}>No runner matches the filter.</p>}
    {groups.map((group) => <QueueGroupView key={group.runner.id || "active"} group={group} onClear={onClear} onPause={onPause} onResume={onResume} onCancel={onCancel} onRemove={onRemove} onAllRecent={onAllRecent}
      spread={spreadOpen === group.runner.id && renderSpread ? renderSpread(group) : null} onSpread={onSpread} moveTargets={moveTargets?.(group) ?? []} onMove={onMove} moving={!!moving} />)}
  </section>;
}

function QueueGroupView({ group, onClear, onPause, onResume, onCancel, onRemove, onAllRecent, spread, onSpread, moveTargets = [], onMove, moving = false }: {
  group: QueueGroup;
  onAllRecent?: (group: QueueGroup, on: boolean) => void;
  spread?: ReactNode;
  onSpread?: (group: QueueGroup) => void;
  moveTargets?: { id: string; label: string }[];
  onMove?: (group: QueueGroup, job: QueueJob, to: string) => void;
  moving?: boolean;
  onClear: (group: QueueGroup) => void;
  onPause: (group: QueueGroup) => void;
  onResume: (group: QueueGroup) => void;
  onCancel: (group: QueueGroup) => void;
  onRemove: (group: QueueGroup, job: QueueJob) => void;
}) {
  const queue = group.state;
  const jobs = [...(queue?.running ? [queue.running] : []), ...(queue?.pending || [])];
  const [allRecent, setAllRecent] = useState(false);
  const recent = [...(queue?.done ?? [])].reverse();
  const shownRecent = allRecent ? recent : recent.slice(0, RECENT_SHOWN);
  // Polls carry only the newest few finished jobs; the console's count says how many there are.
  const recentTotal = Math.max(recent.length, queue?.counts?.done ?? 0);
  const toggleAllRecent = () => { const next = !allRecent; setAllRecent(next); onAllRecent?.(group, next); };
  const pausing = !!queue?.paused?.after_current;
  // Waiting evals that may change runner: not chained, not another job type.
  const movable = useMemo(() => new Set(queue ? movableJobs({ runnerId: group.runner.id, reachable: true, paused: false, running: 0, pending: queue.pending, routes: null }, () => true).map((job) => job.id) : []), [queue, group.runner.id]);
  const canSpread = !!onSpread && movable.size > 0 && moveTargets.length > 0;
  const now = Date.now();
  return <div className={`${styles.queueGroup} ${!queue && !group.loading ? styles.queueGroupDown : ""}`} aria-label={`${group.label} queue`} role="region">
    <div className={styles.queueGroupHead}>
      <div><RunnerChip runnerKey={group.key} label={group.label} title={group.runner.url || undefined} /><b>{group.active ? "launch target" : ""}</b><span>{queueSummary(group)}</span></div>
      {queue && <div className={styles.queueActions}>{queue.paused ? <button className="bl-btn hot" onClick={() => onResume(group)}>RESUME QUEUE</button> : <button className="bl-btn" disabled={!queue.pending.length} onClick={() => onPause(group)}>PAUSE QUEUE</button>}{queue.running?.cancellable && <button className={`bl-btn ${styles.dangerBtn}`} onClick={() => onCancel(group)}>STOP CURRENT</button>}<button className="bl-btn" disabled={!queue.pending.length} onClick={() => onClear(group)}>CLEAR PENDING</button>{onSpread && moveTargets.length > 0 && <button className="bl-btn" disabled={!canSpread || moving} aria-expanded={!!spread} onClick={() => onSpread(group)} title={canSpread ? "Preview spreading this runner's waiting evals over other runners" : "No waiting eval here can move (none, or only chained / non-eval jobs)"}>SPREAD PENDING…</button>}</div>}
    </div>
    {spread}
    {queue && group.error && <p className={styles.queueLate}>Last answer shown: {group.error}, retrying.</p>}
    {!queue && !group.loading && <p className={styles.queueDown}><b>{group.label} is unreachable.</b> {group.error ?? "No answer."} Its jobs are not shown; nothing here is lost.</p>}
    {queue?.paused && <div className={styles.queuePaused}><b>{pausing ? "QUEUE PAUSING AFTER CURRENT RUN." : "QUEUE PAUSED."}</b><span>{queue.paused.reason}</span><small>{queue.counts.pending} pending run{queue.counts.pending === 1 ? "" : "s"} preserved.{queue.paused.kind === "error" ? " Resolve the issue shown above, then resume." : ""}</small></div>}
    {queue && (jobs.length === 0 ? <p className={styles.queueIdle}>Queue is idle.</p> : <div className={styles.jobList}>{jobs.map((job, i) => {
      const isEvalJob = !job.type || job.type === "eval";
      return <div className={styles.job} key={job.id}><b>{job.status === "running" ? "▶ RUNNING" : `#${i + 1}`}</b>{isEvalJob ? <><span>{job.task} <TaskAnimIcon task={job.task} /></span><span>{job.contestant}</span><small>{displayMode(job.mode)} · r{job.rep ?? "?"}</small></> : <OtherJobCells job={job} now={now} />}{job.status === "pending" && <button className={styles.jobAction} aria-label={`REMOVE ${job.task || job.type} FROM QUEUE`} onClick={() => onRemove(group, job)}>REMOVE</button>}{isEvalJob && job.status === "pending" && job.blocked_reason && <small className={styles.jobShare} data-testid="job-blocked"><b>Waiting:</b> {job.blocked_reason}.</small>}{isEvalJob && job.status === "running" && job.progress && <RunningProgress progress={job.progress} />}{!isEvalJob && <OtherJobDetail job={job} now={now} />}{isEvalJob && movable.has(job.id) && onMove && moveTargets.length > 0 && <span className={styles.jobMoves}>{moveTargets.map((target) => <button key={target.id} type="button" disabled={moving} aria-label={`MOVE ${job.task} · ${job.contestant} TO ${target.label}`} title={`Queue this run on ${target.label}, then take it off ${group.label}`} onClick={() => onMove(group, job, target.id)}>MOVE TO {target.label.toUpperCase()}</button>)}</span>}</div>;
    })}</div>)}
    {recent.length > 0 && <><h3>RECENT</h3><div className={styles.jobList}>{shownRecent.map((job) => <div className={styles.job} key={job.id}><b className={job.status === "ok" ? styles.ok : styles.bad}>{job.status}</b>{job.type && job.type !== "eval" ? <OtherJobCells job={job} now={now} outcome={job.error || (job.result ? String((job.result as { status?: string }).status ?? "done") : "")} /> : <><span>{job.task} <TaskAnimIcon task={job.task} /></span><span>{job.contestant}</span><small>{displayMode(job.mode)} · r{job.rep ?? "?"} · {job.error || job.run_id}</small></>}</div>)}</div>{recentTotal > RECENT_SHOWN && <button type="button" className={styles.linkBtn} onClick={toggleAllRecent}>{allRecent ? `SHOW LATEST ${RECENT_SHOWN}` : `SHOW ALL ${recentTotal} RECENT`}</button>}</>}
  </div>;
}

/** The grid cells of a non-eval job row: what it is and which run it works on. */
function OtherJobCells({ job, now, outcome }: { job: QueueJob; now: number; outcome?: string }) {
  const info = describeJob(job, now);
  return <><span>{info.title}</span><span title={info.run?.id}>{info.run ? <>{info.run.task ?? info.run.id}{info.run.model ? <> · {info.run.model}</> : null}</> : "—"}</span><small>{[info.settings.join(" · "), outcome].filter(Boolean).join(" · ")}</small></>;
}

/** Runners for a spread: who they are, whether they answer, their work and their keys. */
type SpreadRunner = { id: string; label: string; key: string; reachable: boolean; backlogS: number; routes: Set<string> | null | undefined };

/**
 * SPREAD PENDING: pick runners, see which waiting evals would go where (duration-balanced, each
 * only to a runner with its key; chained and non-eval jobs stay), then move them in one go.
 */
function SpreadPanel({ group, runners, durationOf, routeOf, busy, onConfirm, onClose }: {
  group: QueueGroup;
  runners: SpreadRunner[];
  durationOf: (key: string) => number;
  routeOf: (contestant: string) => string;
  busy: boolean;
  onConfirm: (moves: Move[]) => void;
  onClose: () => void;
}) {
  const sourceId = group.runner.id;
  const [chosen, setChosen] = useState<string[]>(() => runners.filter((r) => r.reachable).map((r) => r.id));
  const toggle = (id: string) => setChosen((current) => (current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]));
  const checking = runners.filter((r) => chosen.includes(r.id) && r.routes === undefined);
  const keyless = runners.filter((r) => chosen.includes(r.id) && r.routes === null);
  const targets: SplitTarget[] = runners
    .filter((r) => chosen.includes(r.id) && r.routes)
    .map((r) => ({ id: r.id, label: r.label, routes: r.routes as Set<string>, backlogS: r.backlogS }));
  // No plan until every chosen runner's keys are known: a half-known set would show a wrong split.
  const plan = group.state && checking.length === 0 ? planSpread({ runnerId: sourceId, running: group.state.running, pending: group.state.pending }, targets, { durationOf, routeOf }) : null;
  const labelOf = (id: string) => runners.find((r) => r.id === id)?.label ?? id;
  const keyOfId = (id: string) => runners.find((r) => r.id === id)?.key ?? id;
  const SHOWN = 12;
  return <div className={styles.spread} role="region" aria-label={`Spread ${group.label} pending`}>
    <div className={styles.spreadHead}>
      <b>SPREAD {group.label.toUpperCase()}'S WAITING EVALS</b>
      <span className={styles.targetPick} role="group" aria-label="Spread over">
        <b>OVER</b>
        {runners.map((runner) => <button key={runner.id} type="button" aria-pressed={chosen.includes(runner.id)} disabled={!runner.reachable} className={chosen.includes(runner.id) ? styles.targetOn : undefined} onClick={() => toggle(runner.id)} title={runner.reachable ? undefined : `${runner.label} is unreachable`}>{runner.label}{runner.id === sourceId ? " (here)" : ""}</button>)}
      </span>
    </div>
    {checking.length > 0 && <p className={styles.spreadNote}>Checking keys on {checking.map((r) => r.label).join(", ")}…</p>}
    {keyless.length > 0 && <p className={styles.spreadNote}>{keyless.map((r) => r.label).join(", ")}: keys could not be read, so nothing goes there.</p>}
    {plan && <>
      <div className={styles.batchRows}>
        {targets.map((target) => {
          const gets = plan.moves.filter((move) => move.to === target.id).length;
          const keeps = target.id === sourceId ? plan.stays.filter((stay) => stay.reason === null).length : 0;
          return <div className={styles.batchRow} key={target.id}>
            <RunnerChip runnerKey={keyOfId(target.id)} label={labelOf(target.id)} />
            <span>{target.id === sourceId ? `keeps ${keeps} waiting eval${keeps === 1 ? "" : "s"}` : `gets ${gets} run${gets === 1 ? "" : "s"}`}</span>
            <span>≈ {formatEta((plan.shareS.get(target.id) ?? 0) + (target.id === sourceId ? plan.sourceBacklogS : target.backlogS)).replace(/^≈ /, "")} of evals queued after the spread</span>
          </div>;
        })}
      </div>
      {plan.moves.length > 0 ? <ul className={styles.spreadList}>
        {plan.moves.slice(0, SHOWN).map((move) => <li key={move.job.id}>{move.job.task} · {move.job.contestant} <b>→ {labelOf(move.to)}</b></li>)}
        {plan.moves.length > SHOWN && <li>…and {plan.moves.length - SHOWN} more</li>}
      </ul> : <p className={styles.spreadNote}>Nothing would move: {targets.length < 2 && !targets.some((t) => t.id !== sourceId) ? "choose another runner." : "the chosen runners are already as balanced as this queue allows."}</p>}
      {plan.stays.some((stay) => stay.reason) && <p className={styles.spreadNote}>Stay on {group.label}: {plan.stays.filter((stay) => stay.reason).map((stay) => `${stay.job.task} · ${stay.job.contestant} (${stay.reason})`).join("; ")}.</p>}
      {plan.fixed.length > 0 && <p className={styles.spreadNote}>{plan.fixed.length} chained or non-eval job{plan.fixed.length === 1 ? "" : "s"} stay on {group.label}. The running job is never moved.</p>}
    </>}
    <div className={styles.queueActions}>
      <button className="bl-btn hot" disabled={busy || !plan || plan.moves.length === 0 || checking.length > 0} onClick={() => plan && onConfirm(plan.moves)}>{busy ? "MOVING…" : `MOVE ${plan?.moves.length ?? 0} RUN${plan?.moves.length === 1 ? "" : "S"}`}</button>
      <button className="bl-btn" onClick={onClose}>CLOSE</button>
      <small className={styles.spreadNote}>Each run is queued on its new runner first and only then taken off {group.label}, so nothing is lost or doubled. Times are estimates from past runs; a running splat or other Blender job is not counted, because a queued eval stops it.</small>
    </div>
  </div>;
}

/** Balancing for every runner, not only distributed batches. */
function BalanceBar({ auto, onAuto, onRebalance, rebalancing, note }: {
  auto: boolean;
  onAuto: (on: boolean) => void;
  onRebalance: () => void;
  rebalancing: boolean;
  note: string | null;
}) {
  return <div className={styles.balanceBar} role="region" aria-label="Balance runners">
    <b>BALANCE</b>
    <label className={styles.skip}><input type="checkbox" checked={auto} onChange={(event) => onAuto(event.target.checked)} /> Keep runners busy while this page is open: an idle runner takes a waiting eval from a busy one (any eval, not only distributed batches)</label>
    <button className="bl-btn" disabled={rebalancing} onClick={onRebalance}>{rebalancing ? "REBALANCING…" : "REBALANCE NOW"}</button>
    {note && <small><b>Last:</b> {note}</small>}
  </div>;
}

/** Stage, progress, elapsed time and how the job shares the runner, under a non-eval job row. */
function OtherJobDetail({ job, now }: { job: QueueJob; now: number }) {
  const info = describeJob(job, now);
  if (job.status !== "running") {
    return <small className={styles.jobShare}>{info.waiting ? <><b>Waiting:</b> {info.waiting}. </> : null}{info.sharing}</small>;
  }
  return <div className={styles.liveProgress}>
    <div><b>{info.stage ? `Stage: ${info.stage}` : job.type === "splat" || job.type === "splat-bench" ? "Running · stage not reported by this runner yet" : "Running"}{info.detail ? ` · ${info.detail}` : ""}</b><span>{info.elapsedS != null ? fmtElapsed(info.elapsedS) : ""}</span></div>
    {info.pct != null && <div className={styles.progressTrack} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(info.pct * 100)} aria-label={`${info.title} progress`}><i style={{ width: `${info.pct * 100}%` }} /></div>}
    <small>{info.stages.map((stage) => <span key={stage.name} className={stage.state === "running" ? styles.phasePill : stage.state === "failed" ? styles.bad : undefined}>{stage.state === "done" ? "✓ " : ""}{stage.name.toUpperCase()}</span>)}{info.pct != null && <span>{Math.round(info.pct * 100)}% overall</span>}{info.stale && <span className={styles.idleWarn}>no progress written for a while</span>}</small>
    <small className={styles.jobShare}>{info.sharing}</small>
  </div>;
}

function RunningProgress({ progress }: { progress: QueueProgress }) {
  const budget = progress.tool_call_budget;
  const capturing = progress.capture_total != null && progress.capture_completed != null;
  const used = capturing
    ? Math.min(100, progress.capture_percent || 0)
    : budget ? Math.min(100, (progress.tool_calls / budget) * 100) : 0;
  const tokens = progress.tokens_in == null && progress.tokens_out == null
    ? "tokens pending"
    : `${(progress.tokens_in || 0).toLocaleString()} in / ${(progress.tokens_out || 0).toLocaleString()} out`;
  return <div className={styles.liveProgress}>
    <div><b>{progress.activity}{progress.waiting_on_model_s != null ? ` · ${fmtElapsed(progress.waiting_on_model_s)}` : ""}</b><span>{fmtElapsed(progress.elapsed_s)}</span></div>
    <div className={styles.progressTrack} aria-label={capturing ? `${progress.capture_completed} of ${progress.capture_total} capture outputs complete` : `${progress.tool_calls} of ${budget ?? "unknown"} tool calls used`}><i style={{ width: `${used}%` }} /></div>
    <small><span className={styles.phasePill}>{(progress.phase || "running").toUpperCase()}</span>{capturing && <span>{progress.capture_completed} / {progress.capture_total} capture outputs · {progress.capture_percent}%</span>}<span>{progress.tool_calls}{budget ? ` / ${budget}` : ""} tool calls</span><span>{progress.llm_calls} model turn{progress.llm_calls === 1 ? "" : "s"}</span><span>{tokens}</span><span>{progress.cost_unknown ? "cost unknown" : progress.cost_usd == null ? "cost pending" : `${fmtCost(progress.cost_usd)} so far`}</span>{progress.idle_s != null && <span className={progress.idle_s > 180 ? styles.idleWarn : undefined}>last output {fmtElapsed(progress.idle_s)} ago</span>}</small>
  </div>;
}

function reasoningLabel(contestant: Contestant, meta: ModelOption | undefined): { text: string; dim: boolean } {
  const configured = contestant.reasoning && typeof contestant.reasoning.effort === "string" ? String(contestant.reasoning.effort) : null;
  if (configured) return { text: configured, dim: false };
  if (meta?.reasoning?.supported_efforts.length) return { text: meta.reasoning.supported_efforts.join("/"), dim: true };
  if (meta?.supports_reasoning) return { text: "yes", dim: true };
  return { text: "—", dim: true };
}

function ModelsPanel({ listSource, contestants, cells, onChanged, onNotice }: { listSource: string | null; contestants: Contestant[]; cells: RunMatrixCell[]; onChanged: () => Promise<void>; onNotice: (s: string, tone?: NoticeTone) => void }) {
  const [model, setModel] = useState(""); const [slug, setSlug] = useState(""); const [harness, setHarness] = useState("raw");
  const [vision, setVision] = useState(false); const [effort, setEffort] = useState("none"); const [reasoning, setReasoning] = useState("");
  const [options, setOptions] = useState<ModelOption[]>([]); const [searchActive, setSearchActive] = useState(false);
  const [selected, setSelected] = useState<ModelOption | null>(null);
  const [filter, setFilter] = useState("");
  const [catalog, setCatalog] = useState<Map<string, ModelOption>>(new Map());

  // Fetch the catalog once to enrich the registry table with pricing/capabilities.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const all = await request<ModelOption[]>("api/models?limit=2000");
        if (live) setCatalog(new Map(all.map((m) => [m.id, m])));
      } catch { /* the registry table still renders from contestant records */ }
    })();
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!searchActive || model.length < 2) { setOptions([]); return; }
    const timer = window.setTimeout(async () => { try { setOptions(await request<ModelOption[]>(`api/models?search=${encodeURIComponent(model)}&limit=12`)); } catch { setOptions([]); } }, 250);
    return () => window.clearTimeout(timer);
  }, [model, searchActive]);

  const runs = useMemo(() => runsByContestant(cells), [cells]);
  const effortChoice = useMemo(() => effortSelectOptions(selected?.reasoning ?? null), [selected]);
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return contestants.filter((c) => !q || c.slug.toLowerCase().includes(q) || c.model.toLowerCase().includes(q));
  }, [contestants, filter]);

  function pick(option: ModelOption) {
    setSearchActive(false); setSelected(option); setModel(option.id);
    setSlug(option.id.split("/").pop() || ""); setVision(option.supports_vision);
    const choice = effortSelectOptions(option.reasoning);
    setEffort(choice.defaultLevel); setOptions([]);
  }
  function onModelInput(value: string) { setModel(value); setSearchActive(true); if (selected && value !== selected.id) setSelected(null); }

  async function submit(event: FormEvent) {
    event.preventDefault();
    try {
      const baseSlug = applyEffortToSlug(slug, effort);
      const finalSlug = harness === "raw" || baseSlug.startsWith(`${harness}/`)
        ? baseSlug
        : `${harness}/${baseSlug}`;
      const split = reasoning.indexOf(":");
      const custom = split > 0 ? { [reasoning.slice(0, split).trim()]: reasoning.slice(split + 1).trim() } : null;
      await writeContestants(`Added ${finalSlug}`, (target) => request("api/contestants", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: finalSlug, model, vision, reasoning: custom || (effort === "none" ? null : { effort }) }) }, target));
      setSearchActive(false); setSelected(null); setModel(""); setSlug(""); setVision(false); setEffort("none"); setReasoning("");
    } catch (error) { onNotice(error instanceof Error ? error.message : "Could not add contestant", "error"); }
  }
  async function remove(slug: string) {
    if (!window.confirm(`Remove contestant ${slug}?`)) return;
    try { await writeContestants(`Removed ${slug}`, (target) => request(`api/contestants/${slug.split("/").map(encodeURIComponent).join("/")}`, { method: "DELETE" }, target)); }
    catch (error) { onNotice(error instanceof Error ? error.message : "Could not remove contestant", "error"); }
  }
  /**
   * contestants.yaml lives on this PC: write through the local console, then
   * sync a remote active runner so its Models list (what this panel shows)
   * picks the change up. Without a local console, write to the active runner.
   */
  async function writeContestants(done: string, write: (target: string | null) => Promise<unknown>) {
    const { runners, active_id } = await runnerRegistry();
    const target = contestantWriteTarget(runners, active_id);
    await write(target.writeTo);
    let note = `${done}.`;
    let tone: NoticeTone = "ok";
    if (target.fallback) note = `${done} on the active runner only: no local console is registered, so this PC's contestants.yaml is unchanged and the next launch sync will undo it.`;
    if (target.syncActive) {
      try { await syncContent(active_id); }
      catch (error) { note = `${done} locally, but syncing the active runner failed: ${error instanceof Error ? error.message : "unknown error"}`; tone = "error"; }
    }
    onNotice(note, tone);
    await onChanged();
  }

  return <section className={styles.panel}>
    <div className={styles.panelHead}>
      <div><h2>MODELS</h2><p>Registry entries in harness/contestants.yaml, enriched from the live OpenRouter catalog.{listSource ? ` ${listSource}` : ""}</p></div>
      <input className={styles.filter} placeholder="FILTER MODELS…" value={filter} onChange={(e) => setFilter(e.target.value)} />
    </div>
    <div className={styles.modelTableWrap}>
      <table className={styles.modelTable}>
        <thead><tr><th>MODEL</th><th>LAB</th><th>PRICING IN/OUT</th><th>CONTEXT</th><th>REASONING</th><th>VISION</th><th>RUNS</th><th></th></tr></thead>
        <tbody>
          {rows.map((c) => {
            const meta = catalog.get(c.model);
            const pin = pricePerMtok(meta?.prompt_price); const pout = pricePerMtok(meta?.completion_price);
            const reason = reasoningLabel(c, meta);
            return <tr key={c.slug}>
              <td><b>{c.slug}</b><code>{c.model}</code><RouteBadge route={c.provider_route} /></td>
              <td>{meta?.lab || c.model.split("/")[0] || "—"}</td>
              <td>{pin || pout ? `${pin || "?"} / ${pout || "?"}` : "—"}</td>
              <td>{meta?.context_length ? `${Math.round(meta.context_length / 1000)}k` : "—"}</td>
              <td><span className={reason.dim ? styles.badgeDim : styles.badge}>{reason.text}</span></td>
              <td>{c.vision ? "yes" : "no"}</td>
              <td>{runs.get(c.slug) || 0}</td>
              <td><button className={styles.removeBtn} onClick={() => void remove(c.slug)}>REMOVE</button></td>
            </tr>;
          })}
          {rows.length === 0 && <tr><td colSpan={8} className={styles.emptyCell}>No models match “{filter}”.</td></tr>}
        </tbody>
      </table>
    </div>

    <form className={styles.form} onSubmit={submit}>
      <h3>ADD FROM OPENROUTER</h3>
      <label>MODEL ID<input value={model} onChange={(e) => onModelInput(e.target.value)} required /></label>
      {options.length > 0 && <div className={styles.options}>{options.map((o) => <button type="button" key={o.id} onClick={() => pick(o)}><b>{o.id}</b><span>{[o.name, o.context_length ? `${Math.round(o.context_length / 1000)}k ctx` : null, o.supports_reasoning ? "reasoning" : null, o.supports_vision ? "vision" : null].filter(Boolean).join(" · ")}</span></button>)}</div>}
      <label>SLUG<input value={slug} onChange={(e) => setSlug(e.target.value)} required /></label>
      <label>HARNESS<select value={harness} onChange={(e) => setHarness(e.target.value)}><option>raw</option><option>opencode</option><option>claude-code</option></select></label>
      <label>EFFORT<select value={effort} onChange={(e) => setEffort(e.target.value)} disabled={!selected || !selected.supports_reasoning}>
        {effortChoice.options.length ? effortChoice.options.map((o) => <option key={o} value={o}>{o}</option>) : <option value="none">none</option>}
      </select></label>
      <label>CUSTOM REASONING<input placeholder="key:value" value={reasoning} onChange={(e) => setReasoning(e.target.value)} /></label>
      <label className={styles.check}><input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} /> VISION</label>
      <button className="bl-btn hot">ADD CONTESTANT</button>
      {selected && <ModelInspect model={selected} />}
    </form>
  </section>;
}

function ModelInspect({ model }: { model: ModelOption }) {
  const rows: [string, string][] = [];
  const add = (label: string, value: string | null | undefined) => { if (value) rows.push([label, value]); };
  const pin = pricePerMtok(model.prompt_price); const pout = pricePerMtok(model.completion_price);
  if (pin || pout) add("Price", `${pin || "?"} in · ${pout || "?"} out`);
  const cr = pricePerMtok(model.cache_read_price); const cw = pricePerMtok(model.cache_write_price);
  if (cr || cw) add("Cache", `${cr || "—"} read · ${cw || "—"} write`);
  if (model.context_length) add("Context", `${Math.round(model.context_length / 1000)}k tokens`);
  if (model.max_completion_tokens) add("Max out", `${Math.round(model.max_completion_tokens / 1000)}k tokens`);
  add("Vision", model.supports_vision ? "yes" : "no");
  if (model.reasoning) {
    const parts = [model.reasoning.supported_efforts.join(", ")];
    if (model.reasoning.default_effort) parts.push(`default ${model.reasoning.default_effort}`);
    if (model.reasoning.mandatory) parts.push("always on");
    add("Reasoning", parts.join(" · "));
  } else add("Reasoning", "not supported");
  add("Knowledge cutoff", model.knowledge_cutoff);
  return <div className={styles.inspect}>{rows.map(([label, value]) => <div key={label}><small>{label}</small><b>{value}</b></div>)}</div>;
}

const RESULTS_PAGE = 48;

function ResultsPanel({ runs, spendRuns, spendExtra, keySlots, tasks, ranOn, labelFor, filterLabel, total, notice, onOpen, onPublish, onDelete, onDeleteSelected, onOptimizeSelected, splatState, deliverableOf, splatTarget, splatOn, splatRemotes, onSplatOn, onMakeSplats, splatQueuing, onFinish, finishingIds, animate, onSync, syncing, onSynced, backfillRunners }: { animate: AnimateApi; runs: FleetRun[]; spendRuns: FleetRun[] | null; spendExtra: ExtraSpend[]; keySlots: KeySlotsByRoute; tasks: EvalTask[]; ranOn: (run: FleetRun) => string; labelFor: (key: string) => string; filterLabel: string | null; total: number; notice: string | null; onOpen: (id: string, runnerId: string) => void; onPublish: (run: FleetRun, value: boolean) => void; onDelete: (run: FleetRun) => void; onDeleteSelected: (ids: string[]) => void; onOptimizeSelected: (ids: string[]) => void; splatState: (run: FleetRun) => SplatMakeState; deliverableOf: (run: FleetRun) => Deliverable | null; splatTarget: (run: FleetRun) => string; splatOn: string; splatRemotes: { id: string; name: string }[]; onSplatOn: (id: string) => void; onMakeSplats: (ids: string[], ask: boolean) => void; splatQueuing: ReadonlySet<string>; onFinish: (runIds: string[]) => void; finishingIds: ReadonlySet<string>; onSync: () => void; syncing: boolean; onSynced: () => void; backfillRunners: BackfillRunner[] }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [view, setView] = useState<"all" | "limit" | "nosplat">("all");
  const videoTasks = useContext(VideoTasksContext);
  const titles = useMemo(() => new Map(tasks.map((task) => [task.id, task.title] as [string, string])), [tasks]);
  const titleOf = (id: string | null | undefined) => taskTitleFor(id, titles);
  useEffect(() => setSelected((current) => new Set([...current].filter((id) => runs.some((run) => run.run_id === id)))), [runs]);
  const currentVersions = useMemo(
    () => new Map(tasks.map((task) => [task.id, task.prompt_version || "v1"])),
    [tasks],
  );
  // Hundreds of cards each pulling a full-size hero through the runner proxy froze
  // the tab; render a page at a time and let the browser defer offscreen images.
  const [shown, setShown] = useState(RESULTS_PAGE);
  // MAKE SPLATS acts on the selection, or with nothing selected on every eligible run in this list.
  const splatPool = selected.size ? runs.filter((run) => selected.has(run.run_id)) : runs;
  const splatIds = splatPool.filter((run) => splatState(run).kind === "eligible").map((run) => run.run_id);
  const splatSkipped = selected.size ? selected.size - splatIds.length : 0;
  // ANIMATE SELECTED acts on the selected runs that can be animated; each card says why one cannot.
  const animateIds = runs.filter((run) => selected.has(run.run_id) && animate.stateOf(run).kind === "eligible").map((run) => run.run_id);
  // Splat indicators: only status-ok runs get a splat, so the counts, the NO SPLAT view and the summary look at those.
  const splatOverview = useMemo(() => {
    const ok = runs.filter((run) => run.status === "ok");
    const states = ok.map((run) => splatState(run));
    const missing = ok.filter((_, i) => splatBadge(states[i]).bucket === "missing");
    const taskKinds = new Map<string, Deliverable | null>();
    for (const run of ok) if (run.task && !taskKinds.get(run.task)) taskKinds.set(run.task, deliverableOf(run));
    const loading = states.some((state) => state.kind === "blocked" && state.reason === SPLAT_CHECKING_REASON);
    return { summary: summarizeSplats(states), missing, loading, kinds: countTaskKinds(taskKinds) };
  }, [runs, splatState, deliverableOf]);
  // The runs of the current view: SELECT ALL / CLEAR SELECTION act on exactly these.
  const listed = view === "nosplat" ? splatOverview.missing : view === "limit" ? runs.filter(hitLimit) : runs;
  const allSelected = listed.length > 0 && listed.every((run) => selected.has(run.run_id));
  const toggle = (runId: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(runId)) next.delete(runId); else next.add(runId);
    return next;
  });
  return <section className={styles.panel}><div className={styles.panelHead}><div><h2>RUN RESULTS</h2><p>Open a result to inspect its renders, animation video, and interactive 3D scene. {filterLabel ? `Showing ${runs.length} of ${total} runs: those made on ${filterLabel}.` : `${runs.length} runs from every runner.`}</p></div><div className={styles.resultActions}><button className="bl-btn" disabled={syncing} onClick={onSync}>{syncing ? "SYNCING…" : "SYNC NOW"}</button><button className="bl-btn" disabled={!listed.length} title={view === "all" ? undefined : "Selects the runs in the view shown below"} onClick={() => setSelected(allSelected ? new Set() : new Set(listed.map((run) => run.run_id)))}>{allSelected ? "CLEAR SELECTION" : "SELECT ALL"}</button><button className="bl-btn" disabled={!selected.size} onClick={() => onDeleteSelected([...selected])}>DELETE SELECTED ({selected.size})</button><button className="bl-btn" disabled={!selected.size} title="Queue web-optimized GLB companions on the runner holding each run (deliverable: glb tasks only; scene tasks have no GLB and are skipped)" onClick={() => onOptimizeSelected([...selected])}>OPTIMIZE GLB ({selected.size})</button><button className="bl-btn" disabled={!splatIds.length || splatQueuing.size > 0} title={splatIds.length ? `Queue a splat job for ${splatIds.length} ${selected.size ? "selected" : "eligible"} run${splatIds.length === 1 ? "" : "s"} on each run's own runner${splatSkipped ? ` (${splatSkipped} selected can't get one)` : ""}. Asks first: splats are GPU-heavy.` : selected.size ? "None of the selected runs can get a splat: each card says why" : "No run in this list can get a splat: each card says why"} onClick={() => onMakeSplats(splatIds, true)}>{splatQueuing.size > 1 ? "QUEUING SPLATS…" : `MAKE SPLATS (${splatIds.length}${selected.size ? " SELECTED" : ""})`}</button><button className="bl-btn" disabled={!animateIds.length || animate.queuing.size > 0} title={animateIds.length ? `Ask for the animated version of ${animateIds.length} selected run${animateIds.length === 1 ? "" : "s"}: each opens its own scene with the same model, on the runner that made it. Asks first.` : selected.size ? "None of the selected runs can be animated: each card says why" : "Select finished runs to animate them"} onClick={() => animate.onAnimate(runs.filter((run) => selected.has(run.run_id)).map((run) => run.run_id))}>{animate.queuing.size > 1 ? "QUEUING ANIMATIONS…" : `ANIMATE SELECTED (${animateIds.length})`}</button></div></div>{notice && <div className={styles.fleetNotice}>{notice}</div>}<SplatBackfillPanel runners={backfillRunners} /><SyncStrip onSynced={onSynced} />{splatRemotes.length > 0 && <div className={styles.splatOn}><b id="splat-on-label">SPLAT THIS PC&apos;S RUNS ON</b><div className={styles.viewSwitch} role="group" aria-labelledby="splat-on-label">{[...splatRemotes, { id: "local", name: "This PC" }].map((r) => <button key={r.id} type="button" className="bl-btn" aria-pressed={splatOn === r.id} onClick={() => onSplatOn(r.id)}>{r.name}</button>)}</div><small>{splatOn === "local" ? "MAKE SPLAT uses this PC's GPU." : "MAKE SPLAT uploads the scene over the LAN, then queues the job there. Runs made on another runner stay on it."}</small></div>}<div className={styles.viewSwitch} role="group" aria-label="Which runs to list"><button type="button" className="bl-btn" aria-pressed={view === "all"} onClick={() => setView("all")}>ALL RUNS ({runs.length})</button><button type="button" className="bl-btn" aria-pressed={view === "limit"} title="Runs that stopped because they hit their time or tool-call limit" onClick={() => setView("limit")}>OUT OF TIME ({runs.filter(hitLimit).length})</button><button type="button" className="bl-btn" aria-pressed={view === "nosplat"} title="Status-ok runs with no splat and none queued or running; MAKE SPLATS acts on the eligible ones among them" onClick={() => setView("nosplat")}>NO SPLAT ({splatOverview.missing.length})</button></div><SplatSummary overview={splatOverview} />{view === "limit" ? <OutOfTimeRuns runs={runs} titleOf={titleOf} selected={selected} onToggle={toggle} onFinish={onFinish} finishingIds={finishingIds} /> : <>{view !== "nosplat" && <SpendPanel runs={spendRuns} extras={spendExtra} keySlots={keySlots} />}<div className={styles.runGrid}>{listed.slice(0, shown).map((run) => {
    const runVersion = run.prompt_version || "v1";
    const currentVersion = run.task ? currentVersions.get(run.task) : null;
    const outdated = !!currentVersion && runVersion !== currentVersion;
    const rep = runRep(run);
    const noFinish = unfinishableReason(run);
    const splat = splatState(run);
    return <article className={`${styles.runCard} ${selected.has(run.run_id) ? styles.runCardSelected : ""}`} key={run.run_id}>{run.has_hero ? <button className={styles.thumbButton} onClick={() => onOpen(run.run_id, run.runner_id)}><img src={runnerPath(`runs/${encodeURIComponent(run.run_id)}/renders/hero.png`, run.runner_id)} alt="" loading="lazy" decoding="async" /></button> : <button className={styles.noThumb} onClick={() => onOpen(run.run_id, run.runner_id)}>NO RENDER</button>}<div><div className={styles.cardTop}><span className={run.status === "ok" ? styles.ok : styles.bad}>{run.status}</span><label className={styles.resultSelect}><input type="checkbox" aria-label={`Select run ${run.run_id}`} checked={selected.has(run.run_id)} onChange={() => toggle(run.run_id)} /> SELECT</label></div><div className={styles.badgeRow}><RunnerChip runnerKey={ranOn(run)} label={labelFor(ranOn(run))} title={`Ran on ${labelFor(ranOn(run))}${ranOn(run) === "local" ? " (this PC; no sync record names another runner)" : ""}${run.held_by.length ? ` · copies on ${run.held_by.join(", ")}; actions go to ${run.held_by[0]}` : ""}`} />{run.published && <span className={styles.published}>PUBLISHED</span>}{limitInfo(run).marker && <span className={styles.limitBadge} title="The run stopped because it hit this limit, not because the model said it was done">{limitInfo(run).marker}</span>}{!!run.resume_count && <span className={styles.versionBadge} title="This run was already continued after hitting its time or tool-call limit">CONTINUED ×{run.resume_count}</span>}<span className={styles.versionBadge}>{runVersion}</span><span className={styles.versionBadge}>{displayMode(run.mode)} · r{rep ?? "?"}</span>{run.status === "ok" && <SplatBadge state={splat} />}<AnimatedBadge run={run} api={animate} /><RouteBadge route={run.provider_route} backend={run.provider_backend} />{outdated && <span className={styles.outdatedBadge}>OUTDATED · LATEST {currentVersion}</span>}</div><TaskName id={run.task} title={titleOf(run.task)} block /><AnimatedFrom run={run} api={animate} /><code>{run.slug}</code><small>{run.run_id}</small><TaskOutputsLine deliverable={deliverableOf(run)} capturesVideo={!!run.task && videoTasks.has(run.task)} /><div className={styles.runStats}><span>{run.tool_calls ?? "—"} calls</span><span>{fmtCost(run.cost_usd)}</span>{limitInfo(run).working && <span title={`Working time against the limit${limitInfo(run).total ? `; ${limitInfo(run).total}` : ""}`}>{limitInfo(run).working}</span>}</div><AnimateReason run={run} api={animate} />{noFinish && <small className={styles.finishNote} data-testid="finish-reason">Cannot be finished: {noFinish}</small>}{run.status === "ok" && <SplatLine state={splat} target={splatTarget(run)} />}<div><button className="bl-btn" onClick={() => onOpen(run.run_id, run.runner_id)}>PREVIEW</button>{splat.kind === "eligible" && <button className="bl-btn" disabled={splatQueuing.size > 0} title={`Queue a splat job on ${splatTarget(run)} (roughly ${SPLAT_JOB_MINUTES} min of GPU time)`} onClick={() => onMakeSplats([run.run_id], false)}>{splatQueuing.has(run.run_id) ? "QUEUING…" : "MAKE SPLAT"}</button>}{noFinish && <button className="bl-btn" disabled title={`Cannot be finished: ${noFinish}`}>FINISH</button>}<AnimateButton run={run} api={animate} />{resumeTarget(run) && <button className="bl-btn hot" disabled={finishingIds.size > 0} title={`It hit its time or tool-call limit. Continue the same conversation and saved scene on ${resumeTarget(run)?.name}, with the budget it has left.`} onClick={() => onFinish([run.run_id])}>{finishingIds.has(run.run_id) ? "QUEUING…" : "FINISH"}</button>}{run.status === "ok" && <button className="bl-btn" onClick={() => onPublish(run, !run.published)}>{run.published ? "UNPUBLISH" : "PUBLISH"}</button>}<button className="bl-btn" onClick={() => onDelete(run)}>DELETE</button></div></div></article>;
  })}</div>{view === "nosplat" && !listed.length && <p className={styles.limitNote}>{splatOverview.loading ? "Still checking which runs have a splat…" : "Every status-ok run in this list has a splat, has one queued or running, or cannot be told yet (see the SPLAT ? count)."}</p>}{listed.length > shown && <div className={styles.detailActions}><button className="bl-btn" onClick={() => setShown((n) => n + RESULTS_PAGE)}>SHOW MORE ({listed.length - shown} left)</button><button className="bl-btn" onClick={() => setShown(listed.length)}>SHOW ALL</button></div>}</>}</section>;
}

const SPLAT_BADGE_CLASS: Record<SplatBucket, string> = { ready: styles.splatBadgeReady, missing: styles.splatBadgeMissing, pending: styles.splatBadgePending, unknown: styles.splatBadgeUnknown };

/** At-a-glance splat state on a card: SPLAT (ready), NO SPLAT (missing), SPLAT QUEUED / RUNNING; the title says why. */
function SplatBadge({ state }: { state: SplatMakeState }) {
  const badge = splatBadge(state);
  return <span className={`${styles.splatBadge} ${SPLAT_BADGE_CLASS[badge.bucket]}`} title={badge.title} data-testid="splat-badge">{badge.label}</span>;
}

/** What this task's runs must produce (splat always, GLB only for glb tasks, video when the task is judged on one). */
function TaskOutputsLine({ deliverable, capturesVideo }: { deliverable: Deliverable | null; capturesVideo: boolean }) {
  const info = taskOutputLabels(deliverable, capturesVideo);
  return <span className={styles.outputsLine} title={info.title} data-testid="task-outputs"><b>OUTPUTS:</b> {info.outputs.length ? info.outputs.join(" · ") : "?"}<i>{info.kind}</i></span>;
}

/** One line over the listed status-ok runs: splats ready / missing / on the way, and how many tasks need a GLB as well. */
function SplatSummary({ overview }: { overview: { summary: { ready: number; missing: number; pending: number; unknown: number }; kinds: { scene: number; glb: number; unknown: number; glbTasks: string[] } } }) {
  const { summary, kinds } = overview;
  return <p className={styles.splatSummary} data-testid="splat-summary">
    <b title={summary.unknown ? "Unknown: the splat feed is still loading, the run is not on this PC yet, or its task file is missing (cards say SPLAT ?)" : undefined}>Splats:</b> {summary.ready} ready · {summary.missing} missing · {summary.pending} queued/running{summary.unknown ? ` · ${summary.unknown} unknown` : ""}
    <span title={kinds.glb ? `Tasks that also need a GLB: ${kinds.glbTasks.join(", ")}` : "No task in this list needs a GLB"}>Tasks: {kinds.scene} scene (splat) · {kinds.glb} glb (splat + GLB){kinds.unknown ? ` · ${kinds.unknown} unknown` : ""}</span>
  </p>;
}

/** A run card's splat state: ready, queued, running with its stage and bar, eligible, or why not. */
function SplatLine({ state, target }: { state: SplatMakeState; target: string }) {
  if (state.kind === "has-splat") return <small className={styles.splatLine} data-testid="splat-state"><span className={styles.splatPill}>SPLAT READY</span>{state.note ? ` ${state.note}` : ""}</small>;
  if (state.kind === "eligible") return <small className={styles.splatLine} data-testid="splat-state">No splat yet{state.note ? ` (${state.note})` : ""}: MAKE SPLAT queues one on {target}.</small>;
  if (state.kind === "blocked") return <small className={styles.splatLine} data-testid="splat-state">No splat: {state.reason}.</small>;
  if (state.kind === "queued") return <small className={styles.splatLine} data-testid="splat-state"><span className={styles.splatPill}>SPLAT QUEUED</span> {state.job?.runner ? `on ${state.job.runner}` : state.detail ?? ""}{state.job?.runner ? " · waits for evals and the Blender job ahead of it" : ""}</small>;
  const p = state.job.progress;
  const share = p?.overall ?? p?.fraction ?? null;
  return <div className={styles.splatLine} data-testid="splat-state">
    <small><span className={styles.splatPill}>SPLAT RUNNING</span> {state.job.runner ? `on ${state.job.runner} · ` : ""}{p ? p.stage : "no progress reported yet"}{share != null ? ` · ${Math.round(share * 100)}%` : ""}{p?.barText ? ` · ${p.barText}` : ""}{p?.stale ? " · no update for a while" : ""}</small>
    {share != null && <div className={styles.progressTrack} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} aria-label="Splat job progress"><i style={{ width: `${share * 100}%` }} /></div>}
  </div>;
}

/** One allowance bar: month-to-date against a monthly allowance. */
function AllowanceBar({ label, monthUsd, budgetUsd, blocksRuns = true, guide = false }: { label: string; monthUsd: number; budgetUsd: number | null; blocksRuns?: boolean; guide?: boolean }) {
  if (budgetUsd == null) return <>—</>;
  const share = budgetUsd > 0 ? monthUsd / budgetUsd : 1;
  // At or over the allowance a key starts no new paid runs (running ones finish); 0 is a kill switch.
  const blocked = blocksRuns && !guide && monthUsd + 1e-9 >= budgetUsd;
  return <div className={`${styles.budget} ${blocked ? styles.budgetBlocked : ""}`} data-blocked={blocked ? "true" : undefined}><div className={styles.budgetTrack} role="meter" aria-valuemin={0} aria-valuemax={budgetUsd} aria-valuenow={monthUsd} aria-label={`${label} month-to-date spend`}><div className={share >= 1 ? styles.budgetOver : share >= 0.8 ? styles.budgetWarn : styles.budgetFill} style={{ width: `${Math.min(100, share * 100)}%` }} /></div><small>{fmtCost(monthUsd)} / {fmtCost(budgetUsd)} · {fmtCost(Math.max(0, budgetUsd - monthUsd))} left</small>{guide && <small className={styles.budgetGuide} title="Nothing is stopped at this figure. Set an allowance on the key in RUNNER & KEYS to enforce one.">guide only, not enforced</small>}{blocked && <b className={styles.budgetBlockedText}>{budgetUsd === 0 ? "ALL PAID RUNS BLOCKED (allowance 0)" : "NEW RUNS BLOCKED"}</b>}</div>;
}

/** Spend per provider over the listed runs, split per named key, with month-to-date against each allowance. */
function SpendPanel({ runs, extras, keySlots }: { runs: FleetRun[] | null; extras: ExtraSpend[]; keySlots: KeySlotsByRoute }) {
  const spend = useMemo(() => spendByProvider([...(runs ?? []), ...extraSpendRuns(extras)], new Date(), undefined, keySlots), [runs, extras, keySlots]);
  const extraTotals = useMemo(() => extraSpendTotals(extras).filter((t) => t.runs > 0), [extras]);
  if (runs === null) {
    return <section className={styles.spend} aria-label="Spend per provider">
      <div className={styles.spendHead}><b>SPEND BY PROVIDER</b><span>loading every runner…</span></div>
    </section>;
  }
  const keyRow = (route: string, k: KeySpend) => <tr key={`${route}:${k.name}`} className={styles.spendKeyRow}>
    <td><span className={styles.spendKeyName}>{k.name}{k.isDefault ? " (default key)" : ""}</span></td>
    <td>{k.runs}{k.unpriced > 0 && <small> · {k.unpriced} unpriced</small>}</td>
    <td>{fmtCost(k.totalUsd)}</td>
    <td>{fmtCost(k.monthUsd)} <small>({k.monthRuns} runs)</small></td>
    <td><AllowanceBar label={`${route} ${k.name}`} monthUsd={k.monthUsd} budgetUsd={k.budgetUsd} guide={!k.allowanceSet} /></td>
  </tr>;
  return <section className={styles.spend} aria-label="Spend per provider">
    <div className={styles.spendHead}><b>SPEND BY PROVIDER · ALL RUNNERS</b><span>{fmtCost(spend.monthUsd)} in {spend.month} · {fmtCost(spend.totalUsd)} all time</span></div>
    <table className={styles.spendTable}><thead><tr><th>Provider / key</th><th>Runs</th><th>All time</th><th>{spend.month} (UTC)</th><th>Monthly allowance</th></tr></thead><tbody>
      {spend.providers.flatMap((p) => {
        const split = p.keys.length > 1 || (p.keys.length === 1 && !p.keys[0].isDefault);
        return [
          <tr key={p.route}>
            <td><b>{p.route}</b>{split && <small> · {p.keys.length} keys</small>}</td>
            <td>{p.runs}{p.unpriced > 0 && <small title="Runs with no recorded cost; the totals undercount by these."> · {p.unpriced} unpriced</small>}</td>
            <td>{fmtCost(p.totalUsd)}</td>
            <td>{fmtCost(p.monthUsd)} <small>({p.monthRuns} runs)</small></td>
            <td><AllowanceBar label={p.route} monthUsd={p.monthUsd} budgetUsd={p.budgetUsd} blocksRuns={!split} guide={!split && !p.keys[0]?.allowanceSet} /></td>
          </tr>,
          ...(split ? p.keys.map((k) => keyRow(p.route, k)) : []),
        ];
      })}
    </tbody></table>
    {extraTotals.length > 0 && <small className={styles.spendNote} data-testid="spend-extra">Included in the totals above: {extraTotals.map((t) => `${t.source} runs ${fmtCost(t.monthUsd)} this month (${fmtCost(t.totalUsd)} all time, ${t.runs} run${t.runs === 1 ? "" : "s"})`).join(" · ")}. They no longer show in the run list but were billed.</small>}
    <small className={styles.spendNote}>A key's allowance stops NEW runs only: a run already going finishes, so a key can end up over its allowance by at most the run in flight on each runner. Counts every run on every registered runner (a synced run once), failed ones included, plus archived runs and deleted runs (kept in each runner's spend ledger); a run that never got a billed response counts as $0. Runs without a recorded key billed the route's default key. Unreachable runners, requests whose usage the provider never reported, and provider-side charges outside the bench are not counted.</small>
  </section>;
}

function RunOverlay({ detail, animate, splatRow, taskDeliverable, onClose, onPublish, onDelete, onFinish, finishing, finishBlocked }: { detail: RunDetail; animate?: AnimateApi; splatRow?: SplatRunRow; taskDeliverable?: Deliverable | null; onFinish?: () => void; finishing?: boolean; finishBlocked?: string | null; onClose: () => void; onPublish: (value: boolean) => void; onDelete: () => void }) {
  const repair = readRunRepair(detail.metrics.manual_repair);
  const asset = (url: string | null) => repairedAssetUrl(proxyArtifact(url, detail.runner_id), repair);
  const hero = asset(detail.artifacts.hero);
  const capture = detail.metrics.capture && typeof detail.metrics.capture === "object" ? detail.metrics.capture as Record<string, unknown> : null;
  const errors = Array.isArray(detail.metrics.errors) ? detail.metrics.errors.map(String) : [];
  const thisRun = animate?.runById(detail.run_id);
  const variantBlock = detail.metrics.variant && typeof detail.metrics.variant === "object" ? detail.metrics.variant as Record<string, unknown> : null;
  const frames = [detail.artifacts.hero, ...detail.artifacts.turntable]
    .map(asset)
    .filter((src): src is string => src !== null);
  const media: SlotArtifacts = {
    glbSrc: asset(detail.artifacts.glb),
    previewGlbSrc: asset(detail.artifacts.glb_preview ?? null),
    preferredSource: preferredSceneSource(splatRow?.deliverable ?? taskDeliverable, { hasPreview: !!detail.artifacts.glb_preview, hasSplat: !!splatRow?.stages.lod }),
    renderUrl: hero,
    frames,
    videoSrc: asset(detail.artifacts.video),
    orbitVideoSrc: asset(detail.artifacts.orbit_video ?? null),
    label: String(detail.metrics.task || detail.run_id),
    ...rowSplatFacts(splatRow),
    cameraSource: null,
  };
  return <div className={styles.overlay} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><div className={styles.dialog}><div className={styles.dialogHead}><b>{detail.run_id}</b><RouteBadge route={detail.metrics.provider_route} backend={detail.metrics.provider_backend} /><button onClick={onClose}>×</button></div>{(() => { const info = limitInfo({ stop_reason: String(detail.metrics.stop_reason ?? ""), model_time_s: Number(detail.metrics.model_time_s ?? NaN), time_limit_s: Number(detail.metrics.time_limit_s ?? NaN), tool_call_limit: Number(detail.metrics.tool_call_limit ?? NaN), tool_calls: Number(detail.metrics.tool_calls ?? NaN), duration_s: Number(detail.metrics.duration_s ?? NaN) }); const blocker = typeof detail.metrics.resume_blocker === "string" ? detail.metrics.resume_blocker : (finishBlocked ?? null); return info.marker || info.working || onFinish ? <div className={styles.detailActions} data-testid="run-limit-info">{info.marker && <span className={styles.limitBadge}>{info.marker}</span>}{info.working && <span>Worked {info.working}{info.calls ? ` · ${info.calls}` : ""}{info.total ? ` · ${info.total}` : ""}</span>}{onFinish && <button className="bl-btn hot" disabled={finishing} title="It hit its time or tool-call limit. Continue the same conversation and saved scene with the budget it has left." onClick={onFinish}>{finishing ? "QUEUING…" : "FINISH RUN"}</button>}{blocker && !onFinish && <span>Cannot be finished: {blocker}</span>}</div> : null; })()}<RunSlotStage title={String(detail.metrics.task || "Run result")} resetKey={detail.run_id} artifacts={media} syncUrl={false} deliverable={splatRow?.deliverable ?? taskDeliverable ?? undefined} defaultView={splatRow?.defaultView} markWeak={detail.metrics.status === "ok" ? { run: detail.run_id, runnerId: detail.runner_id ?? null } : undefined} /><div className={styles.actionGroups} data-testid="run-actions">{detail.metrics.status === "ok" && <RunActionGroup label="PUBLISH"><button className="bl-btn hot" onClick={() => onPublish(!detail.published)}>{detail.published ? "UNPUBLISH" : "PUBLISH TO SITE"}</button></RunActionGroup>}<RunActionGroup label="DOWNLOADS">{detail.artifacts.glb && <a className="bl-btn" href={proxyArtifact(detail.artifacts.glb, detail.runner_id) || "#"}>DOWNLOAD SCENE.GLB</a>}{detail.artifacts.glb_preview && <a className="bl-btn" href={proxyArtifact(detail.artifacts.glb_preview, detail.runner_id) || "#"} title="The old baked preview GLB">PREVIEW.GLB (LEGACY)</a>}<VideoDownloadLinks links={videoDownloads(detail.run_id, { video: proxyArtifact(detail.artifacts.video, detail.runner_id), videoMp4: proxyArtifact(detail.artifacts.video_mp4 ?? null, detail.runner_id), orbit: proxyArtifact(detail.artifacts.orbit_video ?? null, detail.runner_id), orbitMp4: proxyArtifact(detail.artifacts.orbit_video_mp4 ?? null, detail.runner_id) })} />{detail.metrics.status === "ok" && <SplatShare run={detail.run_id} runnerId={detail.runner_id ?? null} buttonClassName="bl-btn" />}</RunActionGroup>{detail.metrics.status === "ok" && <RunActionGroup label="SPLAT"><SplatFidelity run={detail.run_id} runnerId={detail.runner_id ?? null} buttonClassName="bl-btn" /><Splat4d run={detail.run_id} runnerId={detail.runner_id ?? null} buttonClassName="bl-btn" viewOnly /></RunActionGroup>}{thisRun && animate && animate.stateOf(thisRun).kind !== "none" && <RunActionGroup label="ANIMATE"><AnimateButton run={thisRun} api={animate} /><AnimateReason run={thisRun} api={animate} /></RunActionGroup>}<RunActionGroup label="RUN" apart><button className="bl-btn" onClick={onDelete}>DELETE RUN</button></RunActionGroup></div>{thisRun && animate && <SourceCard run={thisRun} variantBlock={variantBlock} api={animate} />}{thisRun && animate && <AnimatedVersionsList versions={animate.versionsOf(thisRun.run_id)} api={animate} />}{errors.length > 0 && <div className={styles.offline}><b>RUN ERRORS.</b> {errors.join("; ")}</div>}<div className={styles.metrics}>{Object.entries(detail.metrics).filter(([, value]) => typeof value !== "object" || value === null).map(([key, value]) => <div key={key}><small>{key}</small><b>{String(value ?? "—")}</b></div>)}</div>{capture && <><div className={styles.detailActions}><b>CAPTURE</b></div><div className={styles.metrics}>{Object.entries(capture).map(([key, value]) => <div key={key}><small>{key}</small><b>{typeof value === "object" ? JSON.stringify(value) : String(value ?? "—")}</b></div>)}</div></>}</div></div>;
}
