// User intent: pin when ANIMATE is offered or disabled (and the printed reason), where the request goes and what it carries,
// so a paid variant run can never be launched from a run it should not animate, or on a runner that does not hold the scene.
import { describe, it, expect } from "vitest";
import { animateByTarget, animateConfirmText, animateRequestBody, animateState, animatedVersionsBySource, sourceChips, type AnimateContext, type AnimateItem } from "./animateRuns";
import type { FleetRun } from "./evalWorkspace";

const run = (extra: Partial<FleetRun> = {}): FleetRun => ({
  run_id: "chest__sonnet-5__r1__20261130-010101", task: "chest", slug: "sonnet-5", status: "ok", model: "m", done_declared: true, tool_calls: 10,
  cost_usd: 1, tokens_in: 1, tokens_out: 1, cached_tokens: 0, has_hero: true, published: false, runner_id: "archi", held_by: ["Renderbox"],
  holders: [{ id: "archi", name: "Renderbox", loopback: false }], rep: 1, ...extra,
});
const ctx = (extra: Partial<AnimateContext> = {}): AnimateContext => ({
  tasks: [{ id: "chest", status: "active" }, { id: "chest~animate", status: "active", variant: "animate", base_task: "chest" }, { id: "spinner", status: "active" }],
  contestants: [{ slug: "sonnet-5" }],
  home: { id: "archi", name: "Renderbox", local: false },
  down: [],
  ...extra,
});

describe("animateState", () => {
  it("is eligible for a finished ok run, on the runner that made it", () => {
    expect(animateState(run(), ctx())).toEqual({ kind: "eligible", task: "chest~animate", contestant: "sonnet-5", sourceRun: run().run_id, target: { id: "archi", name: "Renderbox", local: false } });
  });
  it("offers nothing for runs that cannot or need not be animated", () => {
    expect(animateState(run({ status: "model_error" }), ctx()).kind).toBe("none");
    expect(animateState(run({ task: "chest~animate", variant: "animate" }), ctx()).kind).toBe("none");
    expect(animateState(run({ task: "spinner" }), ctx()).kind).toBe("none"); // an animated or opted-out task has no variant
    expect(animateState(run({ task: null }), ctx()).kind).toBe("none");
  });
  it("is disabled with the reason for each way a run cannot be animated", () => {
    const reason = (r: FleetRun, c: AnimateContext) => { const s = animateState(r, c); return s.kind === "blocked" ? s.reason : s.kind; };
    expect(reason(run(), ctx({ facts: { blank: true } }))).toMatch(/hero render is blank/);
    expect(reason(run(), ctx({ facts: { hasBlend: false } }))).toMatch(/no saved scene/);
    expect(reason(run(), ctx({ contestants: [{ slug: "other" }] }))).toBe("contestant sonnet-5 is no longer configured");
    expect(reason(run(), ctx({ home: null }))).toMatch(/not connected here/);
    expect(reason(run({ holders: [{ id: "local", name: "Local", loopback: true }], synced_from: "archi" }), ctx())).toMatch(/Renderbox no longer holds this run/);
    expect(reason(run({ holders: [{ id: "local", name: "Local", loopback: true }], synced_from: "archi" }), ctx({ down: ["Renderbox"] }))).toBe("Renderbox is unreachable, and only it holds the scene");
    expect(reason(run(), ctx({ tasks: [{ id: "chest~animate", status: "archived", variant: "animate", base_task: "chest" }] }))).toMatch(/archived/);
  });
  it("matches the contestant across slug spellings and sends the configured one", () => {
    const s = animateState(run({ slug: "sonnet-5" }), ctx({ contestants: [{ slug: "sonnet-5/raw" }] }));
    expect(s.kind === "eligible" && s.contestant).toBe("sonnet-5/raw");
  });
  it("lets the console decide while the contestant list or file facts are unknown", () => {
    expect(animateState(run(), ctx({ contestants: null, facts: null })).kind).toBe("eligible");
  });
});

describe("the request", () => {
  it("names the variant, the same contestant, full mode and the source run", () => {
    const s = animateState(run(), ctx());
    if (s.kind !== "eligible") throw new Error("expected eligible");
    expect(animateRequestBody(s)).toEqual({ task: "chest~animate", contestant: "sonnet-5", mode: "full", source_run: run().run_id });
  });
  it("groups a selection by the runner that holds each scene", () => {
    const mk = (id: string, runner: string): AnimateItem => {
      const r = run({ run_id: id });
      return { run: r, state: { kind: "eligible", task: "chest~animate", contestant: "sonnet-5", sourceRun: id, target: { id: runner, name: runner, local: runner === "local" } } };
    };
    const grouped = animateByTarget([mk("a", "archi"), mk("b", "local"), mk("c", "archi")]);
    expect([...grouped].map(([id, g]) => [id, g.items.map((i) => i.run.run_id)])).toEqual([["archi", ["a", "c"]], ["local", ["b"]]]);
  });
});

describe("animateConfirmText", () => {
  const item = (id: string): AnimateItem => ({ run: run({ run_id: id }), state: { kind: "eligible", task: "chest~animate", contestant: "sonnet-5", sourceRun: id, target: { id: "archi", name: "Renderbox", local: false } } });
  it("says how many, where, and the spend estimate", () => {
    const text = animateConfirmText([item("a"), item("b")], [], { totalUsd: 3.5, knownPairs: 2, unknownPairs: 0 });
    expect(text).toContain("Animate 2 finished scenes?");
    expect(text).toContain("Renderbox: 2 runs");
    expect(text).toContain("about $3.50");
  });
  it("names what was skipped and says when there is no estimate", () => {
    const text = animateConfirmText([item("a")], [{ run: run({ run_id: "z" }), reason: "blank" }], { totalUsd: 0, knownPairs: 0, unknownPairs: 1 });
    expect(text).toContain("Animate 1 finished scene?");
    expect(text).toContain("Skipped 1: z (blank)");
    expect(text).toContain("No spend estimate");
  });
});

describe("animated versions and the source card", () => {
  it("indexes variant runs by their source", () => {
    const v1 = run({ run_id: "v1", task: "chest~animate", variant: "animate", source_run_id: "src" });
    const v2 = run({ run_id: "v2", task: "chest~animate", variant: "animate", source_run_id: "src" });
    const other = run({ run_id: "o", task: "chest~animate", variant: "animate", source_run_id: null });
    expect(animatedVersionsBySource([v1, other, v2]).get("src")?.map((r) => r.run_id)).toEqual(["v1", "v2"]);
  });
  it("chips tell what became of the source", () => {
    expect(sourceChips(null, null)[0].label).toBe("SOURCE NOT LISTED");
    expect(sourceChips(run({ stop_reason: "time" }), null).map((c) => c.label)).toEqual(["SOURCE OUT OF TIME"]);
    expect(sourceChips(run({ finished_at: "2026-12-01T00:00:00Z" }), { source_finished_at: "2026-11-30T00:00:00Z" }).map((c) => c.label)).toEqual(["SOURCE FINISHED AGAIN"]);
    expect(sourceChips(run({ finished_at: "2026-11-30T00:00:00Z" }), { source_finished_at: "2026-11-30T00:00:00Z" })).toEqual([]);
  });
});
