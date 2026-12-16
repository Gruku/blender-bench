"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import RunSlot, { type SlotArtifacts } from "./RunSlot";
import ViewModeBar from "./ViewModeBar";
import { isPhone, usePhone } from "@/lib/usePhone";
import { autoDefaultView, autoResolved, autoUsesSplat, autoUsesVideo, effectiveChoice, offersViewBar, pairViewMode, type DefaultView, type Deliverable } from "@/lib/autoView";
import { useAutoGroup } from "@/lib/useAutoGroup";
import { useViewChoice } from "@/lib/useViewChoice";
import { OrbitSyncProvider } from "./OrbitSync";
import ViewerSyncBar from "./ViewerSyncBar";
import { ViewerSyncProvider } from "./ViewerSyncContext";
import { useImageModal } from "./ImageModal";
import { useDimensionVote } from "./DimensionVote";
import { DIMENSIONS, type VoteDimension } from "@/lib/dimensions";
import Markdown from "./Markdown";
import type { TaskKind } from "@/lib/taskKinds";
import type { SceneSource } from "@/lib/sceneSource";
import { embedReferrerHost, embedSessionHint } from "@/lib/embedClient";
import { imageUrl } from "@/lib/imageUrl";
import { useSlotsLoaded } from "@/lib/useSlotsLoaded";

/** One-click mode: how long UNDO stays available before the vote is actually sent. */
export const UNDO_MS = 5000;

type StagedVote = { c: Choice; body: string; sent: boolean; timer: ReturnType<typeof setTimeout> | null };

/** Send a held vote now (leaving the page, a new pair arriving, a restored page): once, with keepalive so a closing tab still delivers it. */
function sendNow(p: StagedVote | null) {
  if (!p || p.sent) return;
  if (p.timer) clearTimeout(p.timer);
  p.sent = true;
  void fetch("/api/vote", { method: "POST", headers: { "Content-Type": "application/json" }, body: p.body, keepalive: true }).catch(() => {});
}

export type SlotData = {
  /** Opaque per-render token; never a run id (which would leak the model slug). */
  token: string;
  glbSrc: string | null;
  previewGlbSrc?: string | null;
  /** Which GLB the viewer opens on (RAW unless a legacy scene run falls back to its bake). */
  preferredSource?: SceneSource;
  renderUrl: string | null;
  frames: string[];
  /** Animation video URL (token route), or null for still runs. */
  videoSrc: string | null;
  /** Orbit turntable video URL (token route) or null. Distinct from videoSrc. */
  orbitVideoSrc: string | null;
  /** Camera provenance — anonymous caption, safe to show before reveal. */
  cameraSource: "model" | "auto" | null;
  /** Hero camera sidecar (token route) or null/absent. */
  heroCameraSrc?: string | null;
  /** Splat base URL (token route) or null/absent. */
  splatSrc?: string | null;
  /** The splat is finished with ok quality (AUTO may open on it). */
  splatAuto?: boolean;
  /** Inline LQIP of the hero render, the SPLAT poster's first paint. */
  posterLqip?: string | null;
  /**
   * Animated versions only: the still of the scene this side was animated from (token route, blind like every asset).
   * null = that scene is no longer available; absent on a normal run, where no strip is shown.
   */
  sourceStill?: { url: string } | null;
};
export type PairData = {
  task: string;
  /** Task scene brief, identical for both blind slots and safe pre-reveal. */
  prompt: string;
  /** Reference image URLs the task gave the model; same for both slots, safe pre-reveal. */
  references?: string[];
  /** Task-type tags (lib/taskKinds), same for both slots. */
  kinds?: TaskKind[];
  /** The task is animated (judged on video); task-scoped, so identical for both slots. */
  animated?: boolean;
  /** Task default view that AUTO resolves to; task-scoped, so identical for both blind slots. */
  defaultView?: DefaultView;
  /** What the task hands in; task-scoped, so identical for both blind slots. Absent = scene. */
  deliverable?: Deliverable;
  /** Width / height of the hero renders (the wider of the two); the booth is sized to it. */
  aspect?: number;
  a: SlotData;
  b: SlotData;
  isSideSwap: boolean;
  isRepeat: boolean;
  /**
   * Lens round (web-launch-017): when set, the one-keypress vote is framed as
   * this single dimension and records as it instead of "overall". null = the
   * normal overall round (dimension chips shown). Server-decided (stable hash)
   * so it never flips between SSR and hydration.
   */
  lens: VoteDimension | null;
};

type Choice = "a" | "b" | "tie" | "both_bad";
type MobileCandidate = "a" | "b";
type SlotReveal = {
  contestant: string;
  rank: number | null;
  rating: number | null;
  wlt: { w: number; l: number; t: number };
  done: boolean;
  cost: number | null;
};
type Reveal = { winner: string; a: SlotReveal; b: SlotReveal };

// Blind: the viewer label is the task id only, never the contestant.
function artifacts(slot: SlotData, task: string): SlotArtifacts {
  return {
    glbSrc: slot.glbSrc,
    previewGlbSrc: slot.previewGlbSrc,
    preferredSource: slot.preferredSource,
    renderUrl: slot.renderUrl,
    frames: slot.frames,
    videoSrc: slot.videoSrc,
    orbitVideoSrc: slot.orbitVideoSrc,
    heroCameraSrc: slot.heroCameraSrc,
    splatSrc: slot.splatSrc,
    splatAuto: slot.splatAuto,
    posterLqip: slot.posterLqip,
    label: task,
    cameraSource: slot.cameraSource,
  };
}

/** "Scene before animation": the still this side started from, so the motion is judged against what was there (spec decision 11). */
function SourceStrip({ slot, still }: { slot: "A" | "B"; still: { url: string } | null }) {
  const { open } = useImageModal();
  return (
    <div className="source-strip" data-testid={`source-strip-${slot.toLowerCase()}`}>
      <span className="source-strip-label">SCENE BEFORE ANIMATION</span>
      {still ? (
        <button type="button" className="source-strip-img" onClick={() => open(still.url, `Scene before animation, slot ${slot}`)} title="Click to enlarge">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={imageUrl(still.url, 640)} alt={`Scene before animation, slot ${slot}`} loading="lazy" draggable={false} />
          <span className="source-strip-zoom">CLICK TO ENLARGE</span>
        </button>
      ) : (
        <span className="source-strip-none">not available: that scene is no longer in the pool</span>
      )}
    </div>
  );
}

function SlotBanner({ slot, data, picked }: { slot: "A" | "B"; data: SlotReveal; picked: boolean }) {
  return (
    <div className="reveal-banner">
      <div className="rb-top">
        <span className="rb-slot">Slot {slot}</span>
        {picked && <span className="rb-vote">&#9733; YOUR VOTE</span>}
      </div>
      <div className="rb-name">{data.contestant}</div>
      <div className="rb-chips">
        <span className="rb-chip">{data.rank === null ? "unranked" : `#${data.rank} on the bench`}</span>
        <span className="rb-chip">rating {data.rating === null ? "—" : data.rating}</span>
        <span className="rb-chip">
          this run: {data.wlt.w}-{data.wlt.l}-{data.wlt.t}
        </span>
        <span className="rb-chip">done {data.done ? "✓" : "✗"}</span>
        <span className="rb-chip">cost {data.cost === null ? "—" : `$${data.cost.toFixed(2)}`}</span>
      </div>
    </div>
  );
}

export default function VotePanel({
  pair,
  embed = false,
  oneClick = false,
  onDeal,
}: {
  pair: PairData;
  embed?: boolean;
  /**
   * The /gallery strip: A / B / TIE / BOTH BAD cast the vote at once (no SUBMIT). The POST is held for UNDO_MS so UNDO can cancel it
   * (the vote log is append-only, there is no delete), then the next pair loads in place. Buttons wait until both sides have loaded.
   */
  oneClick?: boolean;
  /** Deal the next pair in place (the /gallery strip owns its pair); absent = ask the server to re-render the page. */
  onDeal?: () => void;
}) {
  const router = useRouter();
  const dealRef = useRef<() => void>(() => {});
  dealRef.current = () => (onDeal ? onDeal() : router.refresh());
  // One-click strip: keys only act while the strip is on screen, or after the last click landed inside it.
  const inView = useRef(true);
  const touched = useRef(false);
  const keysLive = () => !oneClick || inView.current || touched.current;
  const colRef = useRef<HTMLDivElement>(null);
  const slotsReady = useSlotsLoaded(oneClick, colRef, `${pair.a.token}|${pair.b.token}`);
  const [pending, setPending] = useState<{ c: Choice; sent: boolean } | null>(null);
  // Phones pin the vote bar to the bottom of the screen. Where the booth sits down a long page (home) that covered
  // everything above it, so the dock is put away until the booth reaches the upper half of the screen.
  const [dockAway, setDockAway] = useState(false);
  useEffect(() => {
    const col = colRef.current;
    if (embed || !col || typeof IntersectionObserver === "undefined") return;
    // The whole booth, not just this column: the rating chips below it still belong to the vote.
    const io = new IntersectionObserver(
      (entries) => setDockAway(!entries.some((e) => e.isIntersecting)),
      { rootMargin: "0px 0px -50% 0px" },
    );
    io.observe(col.closest(".vote-booth") ?? col);
    return () => io.disconnect();
  }, [embed]);
  const dockClass = dockAway ? " dock-away" : "";
  const pendingRef = useRef<StagedVote | null>(null);
  const { isOpen: modalOpen } = useImageModal();
  // AUTO by default for every pair; the vote route stays blind (no ?view= here) and a clicked tile never carries to the next pair.
  const [mode, setMode, modeResolved] = useViewChoice({ syncUrl: false, resetKey: `${pair.a.token}|${pair.b.token}` });
  // Both sides crossfade 2D to 3D together, only once BOTH full scenes are ready.
  const slotAuto = useAutoGroup(["a", "b"], `${pair.a.token}|${pair.b.token}`);
  // Blind: SPLAT is offered only when BOTH sides have one, so the bar never hints that one side differs.
  const splatAvailable = !!pair.a.splatSrc && !!pair.b.splatSrc;
  // A stored "splat" must not reach only one side: both slots render the same effective mode as the bar shows.
  const deliverable = pair.deliverable ?? "scene";
  const showViewBar = offersViewBar(deliverable);
  const slotMode = pairViewMode(deliverable, mode, splatAvailable);
  // AUTO opens the splat only for a scene task AND only when both sides have a ready one: never one side alone.
  const autoSplat = autoUsesSplat(deliverable, [pair.a, pair.b]);
  // ...and AUTO opens the video instead when both sides have one (same rule, so both sides always show the same kind of view).
  const autoVideo = autoUsesVideo([pair.a, pair.b]);
  const openView = autoDefaultView(deliverable, pair.defaultView ?? "3d");
  const autoLabel = autoResolved(autoSplat, openView, !!pair.a.glbSrc && !!pair.b.glbSrc, autoVideo);
  const [showPrompt, setShowPrompt] = useState(false);
  const [choice, setChoice] = useState<Choice | null>(null);
  const isMobile = usePhone();
  // Phone, video pair: the view buttons stay tucked away until asked for, the video is what is being judged.
  const [viewsOpen, setViewsOpen] = useState(false);
  const [mobileCandidate, setMobileCandidate] = useState<MobileCandidate>("a");
  const [viewedCandidates, setViewedCandidates] = useState<Record<MobileCandidate, boolean>>({
    a: true,
    b: false,
  });
  // The pre-reveal dimension signal (optional chips + the always-optional lens)
  // lives in a shared provider so the sidebar chips section — a sibling of this
  // panel — and this panel's atomic vote POST read one source of truth. `lens` is
  // the effective lens (null once dismissed); both reset per pair in the provider.
  const { chips, lens, dismissLens, publishStatus } = useDimensionVote();
  // Same for both blind slots: embedded in each Render Window frame.
  const frameTask = { kinds: pair.kinds ?? [], references: pair.references ?? [] };
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Brief, non-positional keyboard "pressed" flash on the activated button.
  const [flash, setFlash] = useState<Choice | null>(null);
  // Synchronous double-submit guard. `busy` state drives the UI, but state
  // updates are async: two keypresses in the same frame could both pass a
  // busy-state check before React re-renders. This ref flips inside submit()
  // *before* the await, closing that window without a second request path.
  const inFlight = useRef(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoNextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [autoNext, setAutoNext] = useState(false);

  // Auto-next is deliberately opt-in, but once chosen it behaves like a user
  // preference across pairs and page reloads. Read it after mount to keep the
  // server render deterministic.
  useEffect(() => {
    try {
      setAutoNext(window.localStorage.getItem("blender-bench:auto-next-pair") === "true");
    } catch {
      // Storage can be unavailable in privacy-restricted browser contexts.
    }
  }, []);

  // router.refresh() re-runs the server components and hands us a new `pair`
  // prop, but React reconciles this component in place (no remount) — vote
  // state from the previous pair would otherwise stick around, leaving the
  // reveal bar (and its NEXT PAIR button) showing forever. Reset on pair change.
  useEffect(() => {
    setChoice(null);
    setReveal(null);
    setBusy(false);
    setError(null);
    setFlash(null);
    setShowPrompt(false);
    setMobileCandidate("a");
    setViewedCandidates({ a: true, b: false });
    inFlight.current = false;
  }, [pair.a.token, pair.b.token]);

  // A new pair arrived while a vote was still held (the strip was re-dealt under it): that vote belongs to the OLD pair
  // (its body carries the old tokens). Send it now instead of dropping it.
  useEffect(() => {
    return () => {
      sendNow(pendingRef.current);
      pendingRef.current = null;
      setPending(null);
    };
  }, [pair.a.token, pair.b.token]);

  useEffect(() => {
    if (!oneClick) return;
    const el = colRef.current;
    if (!el) return;
    let io: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== "undefined") {
      inView.current = false;
      io = new IntersectionObserver((entries) => {
        inView.current = entries.some((e) => e.isIntersecting);
      }, { threshold: 0.35 });
      io.observe(el);
    }
    const onDown = (e: PointerEvent) => {
      touched.current = e.target instanceof Node && el.contains(e.target);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      io?.disconnect();
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [oneClick]);

  // Leaving the page (a link, a reload, a closed tab) inside the UNDO window must not lose the vote: send it now.
  useEffect(() => {
    const flush = () => sendNow(pendingRef.current);
    // A page restored from the back/forward cache comes back with its toast frozen; the vote went out on pagehide, so resume.
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted || !pendingRef.current) return;
      pendingRef.current = null;
      setPending(null);
      setChoice(null);
      inFlight.current = false;
      dealRef.current();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("pageshow", onShow);
      flush();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || modalOpen || !keysLive()) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      if (e.key === "p" || e.key === "P") {
        e.preventDefault();
        setShowPrompt((visible) => !visible);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen]);

  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
  }, []);

  useEffect(() => {
    if (!reveal || !autoNext) return;
    autoNextTimer.current = setTimeout(() => {
      autoNextTimer.current = null;
      router.refresh();
    }, 3000);
    return () => {
      if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
      autoNextTimer.current = null;
    };
  }, [reveal, autoNext, router]);

  // Publish the submit lifecycle up to the shared provider so the sidebar chips
  // section locks while a vote is in flight and after it is cast.
  useEffect(() => {
    publishStatus({ voted: reveal !== null, busy });
  }, [reveal, busy, publishStatus]);

  function voteBody(c: Choice) {
    return {
      token_a: pair.a.token,
      token_b: pair.b.token,
      winner: c,
      is_side_swap: pair.isSideSwap,
      is_repeat: pair.isRepeat,
      // Lens round (unless dismissed): record the keypress as the framed dimension. Otherwise it's overall (omit) and any
      // clicked chips ride along as bonus signal. Embedded votes are tagged so they can be filtered later.
      ...(embed ? { source: "embed", embed_host: embedReferrerHost(), session_hint: embedSessionHint() } : {}),
      ...(oneClick ? { source: "gallery" } : {}),
      ...(lens ? { dimension: lens } : {}),
      ...(!lens && Object.keys(chips).length ? { dimensions: chips } : {}),
    };
  }

  // One-click: hold the vote for UNDO_MS, then POST the same body the SUBMIT flow sends and deal the next pair in place.
  function stageVote(c: Choice) {
    if (inFlight.current || !slotsReady) return;
    inFlight.current = true;
    setChoice(c);
    setError(null);
    const entry: StagedVote = { c, body: JSON.stringify(voteBody(c)), sent: false, timer: null };
    pendingRef.current = entry;
    setPending({ c, sent: false });
    entry.timer = setTimeout(() => void commitStaged(entry), UNDO_MS);
  }

  async function commitStaged(entry: StagedVote) {
    if (pendingRef.current !== entry || entry.sent) return;
    entry.sent = true;
    setPending({ c: entry.c, sent: true });
    try {
      const res = await fetch("/api/vote", { method: "POST", headers: { "Content-Type": "application/json" }, body: entry.body });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error ?? "vote failed");
      }
      dealRef.current(); // the pair-change effect clears the toast and re-arms the buttons
    } catch (e) {
      setError(e instanceof Error ? e.message : "network error");
      pendingRef.current = null;
      setPending(null);
      setChoice(null);
      inFlight.current = false;
    }
  }

  function undoStaged() {
    const entry = pendingRef.current;
    if (!entry || entry.sent) return;
    if (entry.timer) clearTimeout(entry.timer);
    pendingRef.current = null;
    setPending(null);
    setChoice(null);
    inFlight.current = false;
  }

  const castRef = useRef<(c: Choice) => void>(() => {});
  castRef.current = (c) => (oneClick ? stageVote(c) : void submit(c));

  async function submit(c: Choice) {
    if (inFlight.current) return;
    // Ask the media query itself, not the render state: this protects keyboard/direct submit paths too.
    if (isPhone() && (!viewedCandidates.a || !viewedCandidates.b)) {
      setError("view both variants before voting");
      return;
    }
    inFlight.current = true;
    setChoice(c);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/vote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(voteBody(c)),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setError(j.error ?? "vote failed");
        inFlight.current = false; // failed — let the operator retry this pair
        return;
      }
      setReveal((await res.json()) as Reveal);
      // success: keep inFlight latched so stray keys can't double-record;
      // the pair-change effect clears it when the next pair arrives.
    } catch {
      setError("network error");
      inFlight.current = false;
    } finally {
      setBusy(false);
    }
  }

  function flashKey(c: Choice) {
    setFlash(c);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 200);
  }

  function nextPair() {
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
    autoNextTimer.current = null;
    dealRef.current();
  }

  function toggleAutoNext(enabled: boolean) {
    setAutoNext(enabled);
    try {
      window.localStorage.setItem("blender-bench:auto-next-pair", String(enabled));
    } catch {
      // Keep the in-memory preference working even when storage is unavailable.
    }
  }

  // Global keyboard voting. Single decisive key submits (throughput is the
  // point); the mouse keeps its pick-then-SUBMIT flow. Guards: never fire while
  // typing or with a modifier held, and never while a request is in flight or a
  // reveal is up (that state owns Enter → next pair).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // The image lightbox owns the keyboard while it is open (Esc, etc.); never
      // record a vote or advance the pair from a keypress meant for the modal.
      if (modalOpen || !keysLive()) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;

      if (reveal) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          nextPair();
        }
        return;
      }
      if (inFlight.current) return;

      // Top-row digits mirror the arrows/tie/both-bad for one-handed voting.
      // Keyed off e.code so the *numpad* digits stay free for the viewport
      // controls (numpad "1" reports e.code "Numpad1", top row reports "Digit1").
      let c: Choice | null = null;
      switch (e.code) {
        case "Digit1":
          c = "a";
          break;
        case "Digit2":
          c = "b";
          break;
        case "Digit3":
          c = "tie";
          break;
        case "Digit4":
          c = "both_bad";
          break;
      }
      if (!c) {
        switch (e.key) {
          case "ArrowLeft":
            c = "a";
            break;
          case "ArrowRight":
            c = "b";
            break;
          case "ArrowDown":
          case "t":
          case "T":
            c = "tie";
            break;
          case "x":
          case "X":
            c = "both_bad";
            break;
          case "s":
          case "S":
            e.preventDefault();
            dealRef.current(); // skip: re-deal without recording
            return;
          case "Enter":
          case " ":
            // Bridge for the mouse flow: confirm an already-selected pick.
            // Space and Enter are interchangeable (Space also advances the reveal
            // above); with nothing picked, fall through so Space still scrolls.
            if (choice) {
              e.preventDefault();
              flashKey(choice);
              castRef.current(choice);
            }
            return;
          default:
            return;
        }
      }
      e.preventDefault();
      flashKey(c);
      castRef.current(c);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // Re-bind when the branch (reveal), the pending pick (choice), the chips (a
    // keyboard vote must submit the latest chip verdicts, not a stale closure),
    // or the pair identity changes so the handler never closes over stale state.
  }, [reveal, choice, chips, router, modalOpen, pair.a.token, pair.b.token, pair.isSideSwap, pair.isRepeat, lens]);

  const pickedA = reveal ? reveal.winner === "a" || reveal.winner === "tie" : false;
  const pickedB = reveal ? reveal.winner === "b" || reveal.winner === "tie" : false;

  // Pre-submit selection: the whole slot on the chosen side goes accent so the
  // pick reads instantly. Covers the mouse flow (choice set, awaiting SUBMIT) and
  // the brief keyboard-instant-vote flash. Never during reveal (picked owns that).
  const selectedA = !reveal && (choice === "a" || flash === "a");
  const selectedB = !reveal && (choice === "b" || flash === "b");

  const summary = !reveal
    ? ""
    : reveal.winner === "a"
      ? `you picked Slot A — ${reveal.a.contestant}`
      : reveal.winner === "b"
        ? `you picked Slot B — ${reveal.b.contestant}`
        : reveal.winner === "tie"
          ? "you called it a tie"
          : "both bad — noted";

  const cls = (base: string, c: Choice) =>
    `${base}${choice === c ? " on" : ""}${flash === c ? " flash" : ""}`;

  const lensMeta = lens ? DIMENSIONS.find((d) => d.key === lens) ?? null : null;
  const viewedBoth = viewedCandidates.a && viewedCandidates.b;
  const mobileVoteLocked = isMobile && !viewedBoth;

  function showCandidate(candidate: MobileCandidate) {
    setMobileCandidate(candidate);
    setViewedCandidates((seen) => (seen[candidate] ? seen : { ...seen, [candidate]: true }));
  }

  function choose(c: Choice) {
    if (mobileVoteLocked) return;
    if (oneClick) {
      stageVote(c);
      return;
    }
    setChoice(c);
  }
  // One-click strip: the four verdict buttons wait until both sides have loaded (or been touched); the vote itself is staged, see stageVote.
  const pickDisabled = busy || mobileVoteLocked || (oneClick && !slotsReady);
  const choiceLabel: Record<Choice, string> = { a: "A", b: "B", tie: "TIE", both_bad: "BOTH BAD" };

  // SHOW PROMPT lives inside the vote bar (or the reveal bar) rather than on a row of its own, so the renders get the height.
  const promptToggle = pair.prompt ? (
    <button
      className={`bl-btn vote-prompt-toggle${showPrompt ? " on" : ""}`}
      onClick={() => setShowPrompt((visible) => !visible)}
      aria-pressed={showPrompt}
    >
      {showPrompt ? "✕ HIDE PROMPT" : "▤ SHOW PROMPT"} <kbd className="vb-key">P</kbd>
    </button>
  ) : null;

  return (
    <ViewerSyncProvider>
    <div className="arena-col" ref={colRef}>
      {reveal ? (
        <div className={`reveal-bar votebar-top${dockClass}`}>
          <div className="reveal-copy">
            <span className="reveal-summary">{summary}</span>
            <span className="hint">{embed ? "vote recorded" : "recorded to data/votes.jsonl"} · press Enter for the next pair</span>
            {promptToggle}
          </div>
          <div className="reveal-actions">
            <button className="bl-btn hot next-pair" onClick={nextPair}>
              NEXT PAIR &#9654; <kbd className="vb-key">&#9166;</kbd>
            </button>
            <label className="auto-next">
              <input
                type="checkbox"
                checked={autoNext}
                onChange={(event) => toggleAutoNext(event.currentTarget.checked)}
              />
              auto-next after 3 seconds
            </label>
          </div>
          <div className="vb-side vb-right">
            {showViewBar && <ViewModeBar value={effectiveChoice(mode, splatAvailable)} onChange={setMode} inline splatAvailable={splatAvailable} autoResolved={autoLabel} />}
            <ViewerSyncBar inline />
          </div>
        </div>
      ) : (
        <div
          className={`votebar votebar-top${lensMeta ? " votebar-lens" : ""}${
            viewedBoth ? " mobile-gate-unlocked" : " mobile-gate-locked"
          }${dockClass}`}
        >
          {lensMeta && (
            <div className="vb-lens" role="status">
              <span className="vb-lens-tag">LENS ROUND</span>
              <span className="vb-lens-q">
                which has better <b>{lensMeta.lens}</b>? — your one vote counts for this dimension
              </span>
              <button className="bl-btn vb-lens-off" onClick={dismissLens} disabled={busy}>
                vote overall instead &#10005;
              </button>
            </div>
          )}
          <div id="mobile-vote-gate" className="mobile-vote-gate" role="status">
            {viewedBoth ? (
              <><b>&#10003; BOTH VIEWED</b> — voting unlocked</>
            ) : (
              <><b>VIEW BOTH TO VOTE</b> — open Variant B</>
            )}
          </div>
          <div className="vb-row">
            <div className="vb-side vb-left">
              <button className="bl-btn vb-skip" onClick={() => dealRef.current()} disabled={busy || pending !== null}>
                &#9197; SKIP <kbd className="vb-key">S</kbd>
              </button>
              {promptToggle}
            </div>
            {pending ? (
              <div className="picks vb-toast" role="status" aria-live="polite">
                <span className="vb-toast-text">&#10003; Voted {choiceLabel[pending.c]}</span>
                {pending.sent ? (
                  <span className="vb-toast-sub">loading the next pair&hellip;</span>
                ) : (
                  <>
                    <button className="bl-btn hot vb-undo" onClick={undoStaged}>
                      UNDO
                    </button>
                    <span className="vb-toast-sub">next pair in {UNDO_MS / 1000} s</span>
                    <span className="vb-toast-bar" style={{ animationDuration: `${UNDO_MS}ms` }} aria-hidden="true" />
                  </>
                )}
              </div>
            ) : (
            <div className="picks">
              <button
                className={cls("bl-btn vb-btn vb-win pa", "a")}
                onClick={() => choose("a")}
                disabled={pickDisabled}
              >
                <kbd className="vb-key">&#8592; / 1</kbd> &#9733; A WINS
              </button>
              <div className="mid">
                <button
                  className={cls("bl-btn vb-btn vb-tie", "tie")}
                  onClick={() => choose("tie")}
                  disabled={pickDisabled}
                >
                  TIE <kbd className="vb-key">T / 3</kbd>
                </button>
                <button
                  className={cls("bl-btn vb-btn vb-both-bad", "both_bad")}
                  onClick={() => choose("both_bad")}
                  disabled={pickDisabled}
                >
                  BOTH BAD <kbd className="vb-key">X / 4</kbd>
                </button>
                {!oneClick && (
                  <button
                    className="bl-btn hot vb-btn vb-submit"
                    disabled={!choice || busy || mobileVoteLocked}
                    onClick={() => choice && submit(choice)}
                  >
                    &#10003; SUBMIT <kbd className="vb-key">&#9166; / Space</kbd>
                  </button>
                )}
              </div>
              <button
                className={cls("bl-btn vb-btn vb-win pb", "b")}
                onClick={() => choose("b")}
                disabled={pickDisabled}
              >
                B WINS &#9733; <kbd className="vb-key">2 / &#8594;</kbd>
              </button>
            </div>
            )}
            <div className="vb-side vb-right">
              {showViewBar && <ViewModeBar value={effectiveChoice(mode, splatAvailable)} onChange={setMode} inline splatAvailable={splatAvailable} autoResolved={autoLabel} />}
              <ViewerSyncBar inline />
            </div>
          </div>
          {oneClick && !slotsReady && !pending && (
            <span className="vb-lockhint">looking at both sides first: voting unlocks when both viewers have loaded</span>
          )}
          {error && (
            <div className="vb-hint">
              <span className="msg" style={{ color: "#7f2d00" }}>
                {error}
              </span>
            </div>
          )}
        </div>
      )}
      <div className="mobile-candidate-toolbar">
        <div className="mobile-candidate-switch" role="tablist" aria-label="Candidate preview">
          {(["a", "b"] as const).map((candidate) => (
            <button
              key={candidate}
              className={`bl-btn mobile-candidate-btn${mobileCandidate === candidate ? " on" : ""}`}
              role="tab"
              aria-selected={mobileCandidate === candidate}
              aria-controls={`candidate-${candidate}`}
              onClick={() => showCandidate(candidate)}
            >
              <b>VARIANT {candidate.toUpperCase()}</b>
              <span>{viewedCandidates[candidate] ? "✓ viewed" : "tap to view"}</span>
            </button>
          ))}
        </div>
        {showViewBar && (
          <div className="mobile-viewmode">
            {isMobile && autoVideo && mode === "auto" && !viewsOpen ? (
              <button type="button" className="bl-btn mobile-views-btn" aria-expanded={false} onClick={() => setViewsOpen(true)}>
                MORE VIEWS
              </button>
            ) : (
              <ViewModeBar value={effectiveChoice(mode, splatAvailable)} onChange={setMode} inline splatAvailable={splatAvailable} autoResolved={autoLabel} />
            )}
          </div>
        )}
      </div>
      <div className="arena">
        {showPrompt && pair.prompt && (
          <div className="vote-prompt" role="dialog" aria-label="task prompt">
            <div className="vote-prompt-hd">
              <span>THE TASK — shown to both variants</span>
              <button className="bl-btn hot" onClick={() => setShowPrompt(false)} aria-label="close prompt">
                &#10005;
              </button>
            </div>
            <div className="vote-prompt-body">
              <Markdown>{pair.prompt}</Markdown>
            </div>
          </div>
        )}
        {/* Fresh sync controller per pair (keyed on the tokens) holds both slots'
            orbit videos frame-aligned so voters never judge mismatched frames. */}
        <OrbitSyncProvider key={`${pair.a.token}|${pair.b.token}`}>
          <div id="candidate-a" className={`candidate-panel${mobileCandidate === "a" ? " mobile-active" : ""}`}>
            <RunSlot
              mode={slotMode}
              defaultView={openView}
              autoSplat={autoSplat}
              autoVideo={autoVideo}
              splatViewport={autoSplat}
              auto={slotAuto("a")}
              pending={!modeResolved}
              blind={!reveal}
              title={reveal ? `Slot A — ${reveal.a.contestant}` : "Slot A"}
              artifacts={artifacts(pair.a, pair.task)}
              task={frameTask}
              marked={pickedA}
              selected={selectedA}
              banner={reveal ? <SlotBanner slot="A" data={reveal.a} picked={pickedA} /> : undefined}
              strip={pair.a.sourceStill !== undefined ? <SourceStrip slot="A" still={pair.a.sourceStill} /> : undefined}
            />
          </div>
          <div id="candidate-b" className={`candidate-panel${mobileCandidate === "b" ? " mobile-active" : ""}`}>
            <RunSlot
              mode={slotMode}
              defaultView={openView}
              autoSplat={autoSplat}
              autoVideo={autoVideo}
              splatViewport={autoSplat}
              auto={slotAuto("b")}
              pending={!modeResolved}
              blind={!reveal}
              title={reveal ? `Slot B — ${reveal.b.contestant}` : "Slot B"}
              artifacts={artifacts(pair.b, pair.task)}
              task={frameTask}
              marked={pickedB}
              selected={selectedB}
              banner={reveal ? <SlotBanner slot="B" data={reveal.b} picked={pickedB} /> : undefined}
              strip={pair.b.sourceStill !== undefined ? <SourceStrip slot="B" still={pair.b.sourceStill} /> : undefined}
            />
          </div>
        </OrbitSyncProvider>
      </div>
    </div>
    </ViewerSyncProvider>
  );
}
