// User intent: a provider key's monthly allowance stops NEW paid runs from the Eval Lab (never running ones,
// ruled 2026-12-01). One rule: this mirrors apps/console/console/spend_cap.py and both are pinned by
// __fixtures__/spendAllowanceCases.json; the spend and attribution come from spendByProvider, the panel's own.
import { DEFAULT_KEY_SLOT, runStartedAt, spendByProvider, type KeySlotsByRoute, type RunKeySlot, type RunSummary } from "./evalWorkspace";

export const ROUTE_NAMES: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", openrouter: "OpenRouter" };
const EPSILON = 1e-9;

export type KeyAllowance = {
  route: string;
  keyName: string;
  /** null = no limit. 0 blocks all paid work (a kill switch). */
  allowanceUsd: number | null;
  monthUsd: number;
  /** Recorded month-to-date spend has reached the allowance: no new paid run starts on this key. */
  blocked: boolean;
  reason: string | null;
};

type SpendRun = Parameters<typeof spendByProvider>[0][number];

const allowanceText = (value: number) => (Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`);

/** The allowance state of the key a new run on `route` would bill (activeKey null = the route's default key). */
export function keyAllowanceStatus(
  runs: SpendRun[],
  now: Date,
  route: string,
  activeKey: RunKeySlot | null,
  slots: KeySlotsByRoute = {},
): KeyAllowance {
  // No guide budgets here: only an allowance set on the key's slot is enforced (the panel's default-key bar is a guide).
  const provider = spendByProvider(runs, now, {}, slots).providers.find((p) => p.route === route);
  const wantDefault = !activeKey || activeKey.id === DEFAULT_KEY_SLOT;
  const wanted = activeKey?.name.trim().toLowerCase();
  const key = provider?.keys.find((k) => (wantDefault ? k.isDefault : !k.isDefault && k.name.trim().toLowerCase() === wanted));
  const keyName = key?.name ?? (wantDefault ? "default key" : activeKey!.name);
  const allowanceUsd = key?.budgetUsd ?? null;
  const monthUsd = key?.monthUsd ?? 0;
  const blocked = allowanceUsd != null && monthUsd + EPSILON >= allowanceUsd;
  let reason: string | null = null;
  if (blocked && allowanceUsd != null) {
    const label = ROUTE_NAMES[route] ?? route;
    const spent = `$${monthUsd.toFixed(2)} recorded this month`;
    reason = allowanceUsd === 0
      ? `${label} key '${keyName}' has a $0 monthly allowance, which blocks all paid runs on it (${spent})`
      : `${label} key '${keyName}' is ${monthUsd > allowanceUsd + EPSILON ? "over" : "at"} its ${allowanceText(allowanceUsd)} monthly allowance (${spent})`;
  }
  return { route, keyName, allowanceUsd, monthUsd, blocked, reason };
}

/** What GET api/settings/keys says about one runner: the key each route's new runs bill (null = the default key). */
export function activeKeysFromSettings(
  entry: { routes?: Record<string, { active?: string | null; slots?: { id: string; name: string; persisted?: boolean }[] }> } | null,
): Record<string, RunKeySlot | null> {
  const out: Record<string, RunKeySlot | null> = {};
  for (const [route, info] of Object.entries(entry?.routes ?? {})) {
    const slot = (info.slots ?? []).find((s) => s.id === info.active);
    out[route] = slot && slot.persisted !== false && slot.id !== DEFAULT_KEY_SLOT ? { id: slot.id, name: slot.name } : null;
  }
  return out;
}

export type SpendBlock = KeyAllowance & { runnerIds: string[] };

/**
 * Which routes cannot start paid work, per launch target. A route is blocked on a runner when that runner's
 * active key is at or over its allowance (spend is fleet-wide: the panel's own sum over every runner). Returns
 * null for a runner whose keys are not known yet: the console on that runner still refuses, this only warns early.
 */
export function blockedRoutesByRunner(
  runs: SpendRun[] | null,
  now: Date,
  slots: KeySlotsByRoute,
  activeKeys: Record<string, Record<string, RunKeySlot | null> | undefined>,
  runnerIds: string[],
  routes: string[],
): Map<string, Map<string, KeyAllowance>> {
  const out = new Map<string, Map<string, KeyAllowance>>();
  if (!runs) return out;
  for (const runnerId of runnerIds) {
    const keys = activeKeys[runnerId];
    if (!keys) continue;
    for (const route of routes) {
      const status = keyAllowanceStatus(runs, now, route, keys[route] ?? null, slots);
      if (!status.blocked) continue;
      if (!out.has(runnerId)) out.set(runnerId, new Map());
      out.get(runnerId)!.set(route, status);
    }
  }
  return out;
}

/** The statuses that stop a contestant on EVERY chosen runner (none = it can start somewhere). */
export function contestantBlocks(
  route: string,
  blocked: Map<string, Map<string, KeyAllowance>>,
  runnerIds: string[],
): KeyAllowance[] | null {
  const hits = runnerIds.map((id) => blocked.get(id)?.get(route));
  return runnerIds.length > 0 && hits.every((hit) => hit) ? (hits as KeyAllowance[]) : null;
}

// --- Billed work that no longer shows in the run listing --------------------------------------------------
// A runner's console answers GET api/spend/extra with its archived runs and its deleted ones (the append-only
// spend ledger). They were billed, so they count in the panel and in the allowance. One run_id counts once
// across the fleet: a run still listed anywhere wins, then an archived copy, then the ledger's.

export type ExtraSpendRow = {
  run_id: string;
  started_at: string | null;
  cost_usd: number | null;
  provider_route: string | null;
  provider_key: RunKeySlot | null;
};
export type ExtraSpend = { source: "archived" | "deleted"; run: ExtraSpendRow };

/** Each runner's /api/spend/extra answer (null = unreachable or too old to have it), minus runs still listed. */
export function mergeExtraSpend(
  listedRunIds: Iterable<string>,
  perRunner: ({ archived?: ExtraSpendRow[]; deleted?: ExtraSpendRow[] } | null)[],
): ExtraSpend[] {
  const taken = new Set(listedRunIds);
  const out: ExtraSpend[] = [];
  for (const source of ["archived", "deleted"] as const) {
    for (const entry of perRunner) {
      for (const run of entry?.[source] ?? []) {
        if (!run?.run_id || taken.has(run.run_id)) continue;
        taken.add(run.run_id);
        out.push({ source, run });
      }
    }
  }
  return out;
}

/** The extras as spend rows, for spendByProvider / the allowance rule. */
export const extraSpendRuns = (extras: ExtraSpend[]): ExtraSpendRow[] => extras.map((extra) => extra.run);

export type ExtraSpendTotals = { source: "archived" | "deleted"; runs: number; totalUsd: number; monthUsd: number };

/** Per source: how many runs and USD (all time, and this UTC month) they add to the panel. */
export function extraSpendTotals(extras: ExtraSpend[], now: Date = new Date()): ExtraSpendTotals[] {
  const month = now.toISOString().slice(0, 7);
  return (["deleted", "archived"] as const).map((source) => {
    const totals: ExtraSpendTotals = { source, runs: 0, totalUsd: 0, monthUsd: 0 };
    for (const { source: from, run } of extras) {
      const cost = typeof run.cost_usd === "number" && Number.isFinite(run.cost_usd) ? run.cost_usd : null;
      if (from !== source || cost == null) continue;
      totals.runs += 1;
      totals.totalUsd += cost;
      if (runStartedAt(run)?.toISOString().slice(0, 7) === month) totals.monthUsd += cost;
    }
    return totals;
  });
}

// --- The fleet floor ---------------------------------------------------------------------------------------
// A key is shared by every runner but each console only sees its own runs. The Eval Lab sees them all, so it
// tells every console the fleet's month spend per key (POST api/spend/fleet); a console enforces the larger of
// its own and that number while the push is from this month and under 24 h old.

export type FleetSpendPush = { month: string; totals: { route: string; key: string; usd: number }[] };

/** The fleet's month-to-date spend per (route, key bucket: "default" | "name:<lowercased name>"), keys with none omitted. */
export function fleetMonthTotals(runs: SpendRun[], now: Date, slots: KeySlotsByRoute = {}): FleetSpendPush {
  const summary = spendByProvider(runs, now, {}, slots);
  const totals: FleetSpendPush["totals"] = [];
  for (const provider of summary.providers) {
    for (const key of provider.keys) {
      if (key.monthUsd > 0) totals.push({ route: provider.route, key: key.isDefault ? DEFAULT_KEY_SLOT : `name:${key.name.trim().toLowerCase()}`, usd: Math.round(key.monthUsd * 1e6) / 1e6 });
    }
  }
  return { month: summary.month, totals };
}
