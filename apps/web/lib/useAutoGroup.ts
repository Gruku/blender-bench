"use client";
// User intent: one place that tracks "are all 3D panes ready, and did the user touch the stage" for a
// group of slots (1 on the run page, 2 on compare/vote), so the AUTO crossfade is gated identically everywhere.
import { useCallback, useMemo, useState } from "react";
import { autoGate, type AutoGate } from "./autoView";

export type AutoSlotHandle = {
  gate: AutoGate;
  onReadyChange: (ready: boolean) => void;
  onInteract: () => void;
  /** After a cancel: every pane's full scene is ready, so a "3D READY" control may be offered. */
  canReveal: boolean;
  /** The user asked for 3D: lifts the cancel for the whole group. */
  onReveal: () => void;
};

type GroupState = { key: string; ready: Record<string, boolean>; cancelled: boolean; revealed: boolean };
const blank = (key: string): GroupState => ({ key, ready: {}, cancelled: false, revealed: false });

/**
 * `ids` names the slots on stage; readiness is keyed by id, so a lineup change drops only the slots that
 * left and a pane that stays keeps its readiness. `contentKey` identifies the content itself (a vote pair,
 * a scene); a new key forgets everything, including a cancel.
 */
export function useAutoGroup(ids: readonly string[], contentKey = ""): (id: string) => AutoSlotHandle {
  const [state, setState] = useState<GroupState>(() => blank(contentKey));
  const cur = state.key === contentKey ? state : blank(contentKey);
  const idsKey = ids.join("|");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const flags = useMemo(() => ids.map((id) => cur.ready[id] === true), [idsKey, cur.ready]);
  const gate = autoGate(flags, cur.cancelled && !cur.revealed);
  const canReveal = cur.cancelled && !cur.revealed && flags.length > 0 && flags.every(Boolean);
  const patch = useCallback(
    (f: (p: GroupState) => GroupState) => setState((p) => f(p.key === contentKey ? p : blank(contentKey))),
    [contentKey],
  );
  const onReveal = useCallback(() => patch((p) => ({ ...p, revealed: true })), [patch]);
  const onInteract = useCallback(() => patch((p) => ({ ...p, cancelled: true })), [patch]);
  return useCallback(
    (id: string) => ({
      gate,
      canReveal,
      onReveal,
      onInteract,
      onReadyChange: (r: boolean) => patch((p) => (p.ready[id] === r ? p : { ...p, ready: { ...p.ready, [id]: r } })),
    }),
    [gate, canReveal, onReveal, onInteract, patch],
  );
}
