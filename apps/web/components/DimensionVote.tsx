"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { DIMENSIONS, type VoteDimension, type DimensionVerdict } from "@/lib/dimensions";

type Chips = Partial<Record<VoteDimension, DimensionVerdict>>;

type DimensionVoteValue = {
  /** Clicked per-dimension verdicts, ridden along in the atomic overall vote POST. */
  chips: Chips;
  /** Toggle a verdict (clicking the active one clears it). Mouse-only bonus signal. */
  setChip: (dim: VoteDimension, verdict: DimensionVerdict) => void;
  /**
   * Effective lens for this round: the pair's lens, but only when the voter has
   * opted into lens rounds AND has not dismissed this one. null otherwise (the
   * default), so lens rounds never appear unless explicitly enabled.
   */
  lens: VoteDimension | null;
  /** Dismiss the lens → reverts to a normal overall round (chips re-enable). */
  dismissLens: () => void;
  /** Lens-rounds preference (localStorage-backed, default off). */
  lensEnabled: boolean;
  /** Toggle the lens-rounds preference; persisted so it sticks across pairs/sessions. */
  setLensEnabled: (on: boolean) => void;
  /** The vote has been cast (reveal is up): the sidebar locks, showing what was sent. */
  voted: boolean;
  /** A submission is in flight: chips freeze, same as the pre-move behaviour. */
  busy: boolean;
  /** VotePanel publishes its submit lifecycle up so the sibling sidebar can lock. */
  publishStatus: (s: { voted: boolean; busy: boolean }) => void;
};

const Ctx = createContext<DimensionVoteValue | null>(null);

/** localStorage key for the opt-in lens-rounds preference. */
const LENS_PREF_KEY = "bench_lens_rounds";

/**
 * Shares the pre-reveal dimension signal between the arena {@link VotePanel} — which
 * owns the atomic vote POST and the keyboard flow — and the sidebar chips section,
 * which VoteBooth renders as a *sibling* of VotePanel (so VotePanel cannot provide
 * context to it). Lifting `chips`/lens dismissal here lets both touch one source of
 * truth; VotePanel.submit still reads `chips`/`lens` from here, so the dimension
 * signal stays atomic with the overall vote. Everything resets when the pair's
 * opaque render tokens change — the same per-pair key VotePanel resets on.
 */
export function DimensionVoteProvider({
  tokenA,
  tokenB,
  pairLens,
  children,
}: {
  tokenA: string;
  tokenB: string;
  pairLens: VoteDimension | null;
  children: React.ReactNode;
}) {
  const [chips, setChips] = useState<Chips>({});
  const [lensOff, setLensOff] = useState(false);
  const [status, setStatus] = useState({ voted: false, busy: false });
  // Lens-rounds opt-in. Default off on the server and the first client render so
  // SSR and hydration agree (no lens banner either way); the stored preference is
  // read in an effect after mount, flipping it on only if the voter chose it.
  const [lensEnabled, setLensEnabledState] = useState(false);

  useEffect(() => {
    try {
      setLensEnabledState(window.localStorage.getItem(LENS_PREF_KEY) === "1");
    } catch {
      // localStorage unavailable (private mode, SSR guard) — stay off.
    }
  }, []);

  const setLensEnabled = useCallback((on: boolean) => {
    setLensEnabledState(on);
    try {
      window.localStorage.setItem(LENS_PREF_KEY, on ? "1" : "0");
    } catch {
      // best-effort persistence; the in-memory toggle still works this session.
    }
  }, []);

  // Per-pair reset: a fresh pair clears chips, any lens dismissal, and the
  // published submit status. Keyed on the opaque tokens, matching VotePanel.
  // The lens *preference* is intentionally NOT reset here — it persists.
  useEffect(() => {
    setChips({});
    setLensOff(false);
    setStatus({ voted: false, busy: false });
  }, [tokenA, tokenB]);

  const setChip = useCallback((dim: VoteDimension, verdict: DimensionVerdict) => {
    setChips((prev) => {
      const next = { ...prev };
      if (next[dim] === verdict) delete next[dim];
      else next[dim] = verdict;
      return next;
    });
  }, []);

  const dismissLens = useCallback(() => setLensOff(true), []);
  const publishStatus = useCallback((s: { voted: boolean; busy: boolean }) => {
    // Only re-render on an actual change so VotePanel's publish effect can fire
    // every render without churning the sidebar.
    setStatus((prev) => (prev.voted === s.voted && prev.busy === s.busy ? prev : s));
  }, []);

  // Lens shows only when opted in and not dismissed for this pair. Off by default.
  const lens = lensEnabled && !lensOff ? pairLens : null;

  const value = useMemo<DimensionVoteValue>(
    () => ({
      chips,
      setChip,
      lens,
      dismissLens,
      lensEnabled,
      setLensEnabled,
      voted: status.voted,
      busy: status.busy,
      publishStatus,
    }),
    [chips, setChip, lens, dismissLens, lensEnabled, setLensEnabled, status.voted, status.busy, publishStatus],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDimensionVote(): DimensionVoteValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useDimensionVote must be used inside a DimensionVoteProvider");
  return v;
}

/** One-line plain-language gloss per dimension, shown under each chip row. */
const DIM_HINTS: Record<VoteDimension, string> = {
  light: "which is lit better?",
  comp: "framing & composition",
  model: "geometry & shapes",
  mtrl: "materials & surfaces",
  render: "final image quality",
  adhr: "matches the prompt?",
};

/**
 * The sidebar dimension-voting section (web-launch-021): moved out of the cramped
 * strip under the vote bar to where each verdict can be explained. Pre-reveal and
 * mouse-only; it locks during an active lens round (the main vote already counts
 * for that dimension) and after the vote is cast (verdicts were sent with it).
 */
export function DimensionSidebar() {
  const { chips, setChip, lens, voted, busy, lensEnabled, setLensEnabled } = useDimensionVote();
  const lensMeta = lens ? DIMENSIONS.find((d) => d.key === lens) ?? null : null;
  const lensActive = lensMeta !== null;
  const locked = voted || busy || lensActive;

  return (
    <div className="dims-sec">
      <span className="lbl">RATE THE DETAILS &mdash; optional</span>
      <p className="dim-intro">beyond the overall pick — call individual wins.</p>
      {lensActive && (
        <p className="dim-note">lens round — your main vote counts for {lensMeta!.lens}.</p>
      )}
      {voted && !lensActive && <p className="dim-note">recorded — sent with your vote.</p>}
      <div className={`dims${locked ? " locked" : ""}`} aria-label="optional dimension verdicts">
        {DIMENSIONS.map((d) => (
          <div className="dim-row" key={d.key}>
            <div className="dr-top">
              <span className="dn">{d.label}</span>
              <span className="dim-chips">
                {(["a", "tie", "b"] as DimensionVerdict[]).map((v) => (
                  <button
                    key={v}
                    type="button"
                    className={`dim-chip${chips[d.key] === v ? " on" : ""}`}
                    onClick={() => setChip(d.key, v)}
                    disabled={locked}
                    aria-pressed={chips[d.key] === v}
                    aria-label={`${d.label} ${v === "a" ? "A better" : v === "b" ? "B better" : "equal"}`}
                  >
                    {v === "a" ? "A" : v === "b" ? "B" : "="}
                  </button>
                ))}
              </span>
            </div>
            <span className="dx">{DIM_HINTS[d.key]}</span>
          </div>
        ))}
      </div>
      <label className="lens-pref">
        <input
          type="checkbox"
          checked={lensEnabled}
          onChange={(e) => setLensEnabled(e.target.checked)}
        />
        <span>lens rounds &mdash; occasionally answer for one dimension</span>
      </label>
    </div>
  );
}
