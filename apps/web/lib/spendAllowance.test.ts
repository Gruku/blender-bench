// User intent: the Eval Lab's allowance gate must agree with the console's (shared fixture) and block only
// where every chosen runner's active key is over its allowance.
import { describe, expect, it } from "vitest";
import cases from "./__fixtures__/spendAllowanceCases.json";
import { activeKeysFromSettings, blockedRoutesByRunner, contestantBlocks, extraSpendRuns, extraSpendTotals, fleetMonthTotals, keyAllowanceStatus, mergeExtraSpend } from "./spendAllowance";

describe("keyAllowanceStatus", () => {
  it.each(cases.cases.map((c) => [c.name, c] as const))("matches the pinned case: %s", (_name, c) => {
    const status = keyAllowanceStatus(c.runs as never, new Date(c.now), c.route, c.activeKey, c.slots as never);
    expect(status.allowanceUsd).toBe(c.expect.allowanceUsd);
    expect(status.monthUsd).toBeCloseTo(c.expect.monthUsd, 6);
    expect(status.blocked).toBe(c.expect.blocked);
    expect(status.reason).toBe(c.expect.reason);
  });
});

describe("activeKeysFromSettings", () => {
  it("reads the key each route bills: a saved named slot, else the default key", () => {
    expect(activeKeysFromSettings({ routes: {
      anthropic: { active: "k-1", slots: [{ id: "default", name: "Anthropic", persisted: true }, { id: "k-1", name: "Anthropic 200", persisted: true }] },
      openai: { active: "default", slots: [{ id: "default", name: "OpenAI", persisted: true }] },
      google: { active: null, slots: [] },
    } })).toEqual({ anthropic: { id: "k-1", name: "Anthropic 200" }, openai: null, google: null });
    expect(activeKeysFromSettings(null)).toEqual({});
  });
});

describe("blocking per runner", () => {
  const runs = [{ run_id: "a__m__r1__20261201-000000", started_at: "2026-12-01T00:00:00Z", cost_usd: 95, provider_route: "openai", provider_key: null }];
  const slots = { openai: [{ id: "default", name: "OpenAI", allowance_usd: 90 }] };
  const now = new Date("2026-12-01T10:00:00Z");
  const keys = { a: { openai: null }, b: { openai: { id: "k-9", name: "Spare" } } };

  it("blocks a route where that runner's active key is over, and a contestant only when every chosen runner is blocked", () => {
    const blocked = blockedRoutesByRunner(runs, now, { ...slots, openai: [...slots.openai, { id: "k-9", name: "Spare", allowance_usd: 500 }] }, keys, ["a", "b"], ["openai", "anthropic"]);
    expect([...blocked.get("a")!.keys()]).toEqual(["openai"]);
    expect(blocked.has("b")).toBe(false);
    expect(contestantBlocks("openai", blocked, ["a"])).toHaveLength(1);
    expect(contestantBlocks("openai", blocked, ["a", "b"])).toBeNull();
    expect(contestantBlocks("anthropic", blocked, ["a"])).toBeNull();
  });

  it("fails open while spend or a runner's keys are unknown (the console still refuses)", () => {
    expect(blockedRoutesByRunner(null, now, slots, keys, ["a"], ["openai"]).size).toBe(0);
    expect(blockedRoutesByRunner(runs, now, slots, {}, ["a"], ["openai"]).size).toBe(0);
  });
});

describe("archived and deleted spend", () => {
  const row = (run_id: string, cost: number) => ({ run_id, started_at: "2026-12-01T00:00:00Z", cost_usd: cost, provider_route: "openai", provider_key: null });
  const now = new Date("2026-12-01T10:00:00Z");

  it("counts a run once across the fleet: still listed beats archived beats deleted", () => {
    const extras = mergeExtraSpend(["listed"], [
      { archived: [row("listed", 9), row("arch", 5)], deleted: [row("arch", 5), row("gone", 3)] },
      null, // an unreachable or old runner adds nothing
      { deleted: [row("gone", 3), row("gone2", 1)] },
    ]);
    expect(extras.map((e) => [e.source, e.run.run_id])).toEqual([["archived", "arch"], ["deleted", "gone"], ["deleted", "gone2"]]);
  });

  it("their spend reaches the allowance rule and the panel's per-source line", () => {
    const extras = mergeExtraSpend([], [{ archived: [row("arch", 40)], deleted: [row("gone", 52.12)] }]);
    const status = keyAllowanceStatus([...extraSpendRuns(extras)], now, "openai", null, { openai: [{ id: "default", name: "OpenAI", allowance_usd: 90 }] });
    expect(status.monthUsd).toBeCloseTo(92.12, 6);
    expect(status.blocked).toBe(true);
    const totals = extraSpendTotals(extras, now);
    expect(totals.find((t) => t.source === "deleted")).toMatchObject({ runs: 1, monthUsd: 52.12 });
    expect(totals.find((t) => t.source === "archived")).toMatchObject({ runs: 1, totalUsd: 40 });
  });
});

describe("fleet floor and explicit allowances", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const run = (id: string, cost: number, route: string, key: { id: string; name: string } | null) =>
    ({ run_id: id, started_at: "2026-12-01T00:00:00Z", cost_usd: cost, provider_route: route, provider_key: key });

  it("totals the fleet's month per route and key bucket, named keys by lowercased name, zero keys omitted", () => {
    const push = fleetMonthTotals([
      run("a__m__r1__20261201-000000", 60, "openai", null),
      run("a__m__r2__20261201-000000", 35, "openai", { id: "default", name: "OpenAI" }),
      run("a__m__r3__20261201-000000", 7.5, "openai", { id: "k-9", name: "Spare Key" }),
      { run_id: "old__m__r1__20201201-000000", started_at: "2020-12-01T00:00:00Z", cost_usd: 900, provider_route: "anthropic", provider_key: null },
    ], now, { openai: [{ id: "default", name: "OpenAI", allowance_usd: 90 }, { id: "k-9", name: "Spare Key", allowance_usd: 50 }] });
    expect(push.month).toBe("2026-12");
    expect(push.totals).toEqual([
      { route: "openai", key: "default", usd: 95 },
      { route: "openai", key: "name:spare key", usd: 7.5 },
    ]);
  });

  it("enforces only an allowance set on the slot: the default key's route guide budget never blocks", () => {
    const runs = [run("a__m__r1__20261201-000000", 500, "anthropic", null)];
    const guide = keyAllowanceStatus(runs, now, "anthropic", null, { anthropic: [{ id: "default", name: "Anthropic", allowance_usd: null }] });
    expect(guide).toMatchObject({ allowanceUsd: null, blocked: false, monthUsd: 500 });
    expect(keyAllowanceStatus(runs, now, "anthropic", null, {})).toMatchObject({ allowanceUsd: null, blocked: false });
  });
});
