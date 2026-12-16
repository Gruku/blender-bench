// @vitest-environment jsdom
// User intent: pin ANIMATE in the Eval Lab: where it is offered, the printed reason when it is off, and that a launch asks first,
// syncs the runner, and sends the variant pinned to the very run (source_run) to the runner that made it.
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import EvalWorkspace from "./EvalWorkspace";

vi.mock("./RunSlotStage", () => ({ default: () => <div data-testid="run-media-stage" /> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.clear(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const bareKey = (key: string | undefined) => (key ?? "").replace(/[?&]done(?:_since)?=[^&]*/g, "").replace(/^([^?]*)&/, "$1?");

const TASKS = [
  { id: "task-a", title: "Task A", category: "scene", difficulty: 2, rigidity: 3, prompt_version: "v1", status: "active", depends_on: null, variant: null },
  { id: "task-a~animate", title: "Task A · animated", category: "animation", difficulty: 2, rigidity: 3, prompt_version: "v1", status: "active", depends_on: "task-a", variant: "animate", base_task: "task-a" },
  { id: "task-b", title: "Task B", category: "animation", difficulty: 4, rigidity: 1, prompt_version: "v2", status: "active", depends_on: null, variant: null },
];
const CONTESTANTS = [{ slug: "model-a", model: "lab/model-a", harness: "raw", vision: true, reasoning: null }];
const run = (id: string, over: Record<string, unknown> = {}) => ({
  run_id: id, task: "task-a", model: "lab/model-a", slug: "model-a", status: "ok", done_declared: true, tool_calls: 5, cost_usd: 0.5, cached_tokens: null,
  tokens_in: 1000, tokens_out: 100, prompt_version: "v1", mode: "full", rep: 1, has_hero: false, published: false, ...over,
});
const RUNS = [
  run("ok-a", { rep: 3 }), run("ok-b"), run("blank-a"), run("failed-a", { status: "model_error" }), run("gone-a", { slug: "removed-model" }),
  run("anim-b", { task: "task-b" }), run("vrun", { task: "task-a~animate", variant: "animate", base_task: "task-a", source_run_id: "ok-a", rep: 1 }),
];
const row = (id: string, over: Record<string, unknown> = {}) => ({ id, task: "task-a", slug: "model-a", stages: { views: false, trained: false, lod: false, published: false }, reached: null, hasScene: true, hasBlend: true, lodBytes: null, deliverable: "scene", ...over });

function stub(registry: { id: string; name: string; url: string }[] = [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }], active = "hub") {
  const calls: { key: string; query: string; method: string; body: Record<string, unknown> | null }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-content-sync")) { calls.push({ key: "content-sync", query: url.split("?")[1] ?? "", method: init?.method ?? "GET", body: null }); return json({ synced: false, hash: "h", files: 0, runner: "hub" }); }
    if (url.startsWith("/api/dev/splat-release")) return json({ runs: RUNS.map((r) => row(r.run_id, r.run_id === "blank-a" ? { statusStage: "blank" } : {})), runners: [{ id: "hub", name: "Renderbox", reachable: true, splat_capable: true }] });
    if (url.startsWith("/api/dev/runner-connection")) return json({ runners: registry, active_id: active });
    const [key, query = ""] = bareKey(url.split("/api/dev/runner/")[1]).split("?");
    // each runner lists only what it holds: the local console is empty here, the hub made every run
    if (key === "api/runs" && !init?.method && (/bench_runner=loc/.test(query) || (!query && active === "loc"))) return json([]);
    if (init?.method === "POST") { const body = init.body ? JSON.parse(String(init.body)) : null; calls.push({ key, query, method: "POST", body }); return json({ id: "j1" }); }
    const table: Record<string, unknown> = {
      "api/tasks": TASKS, "api/contestants": CONTESTANTS, "api/runs": RUNS, "api/run-matrix": { cells: [] },
      "api/queue": { running: null, pending: [], done: [], paused: null, counts: { pending: 0, done: 0, running: 0, total: 0 } },
      "api/system-prompt": { id: "blender-bench", title: "Blender-Bench competition prompt", version: "v1" },
    };
    return json(table[key]);
  }));
  return calls;
}

async function openResults() {
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  await screen.findByText("ok-a");
  await waitFor(() => expect(within(card("blank-a")).getByTestId("animate-reason")).toBeTruthy());
}
const card = (id: string) => screen.getByText(id).closest("article") as HTMLElement;

it("offers ANIMATE on finished runs of tasks that have a variant, and prints why it is off elsewhere", async () => {
  stub();
  await openResults();
  const enabled = within(card("ok-a")).getByRole("button", { name: "ANIMATE" }) as HTMLButtonElement;
  expect(enabled.disabled).toBe(false);
  expect(within(card("blank-a")).getByTestId("animate-reason").textContent).toMatch(/hero render is blank/);
  expect((within(card("blank-a")).getByRole("button", { name: "ANIMATE" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(card("gone-a")).getByTestId("animate-reason").textContent).toMatch(/contestant removed-model is no longer configured/);
  // nothing on offer: a failed run, an already animated task, and a variant run itself
  for (const id of ["failed-a", "anim-b", "vrun"]) expect(within(card(id)).queryByRole("button", { name: "ANIMATE" })).toBeNull();
});

it("links a source run and its animated versions both ways", async () => {
  stub();
  await openResults();
  expect(within(card("vrun")).getByText(/ANIMATED/)).toBeTruthy();
  expect(within(card("vrun")).getByRole("button", { name: "from r3" })).toBeTruthy();
  const badge = within(card("ok-a")).getByRole("button", { name: "ANIMATED ×1" });
  fireEvent.click(badge);
  expect(within(card("ok-a")).getByTestId("animated-versions").textContent).toContain("vrun");
  expect(within(card("ok-b")).queryByRole("button", { name: /ANIMATED ×/ })).toBeNull();
});

it("ANIMATE asks first, syncs the runner, and sends the variant pinned to that run to the runner that made it", async () => {
  const calls = stub();
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  await openResults();
  fireEvent.click(within(card("ok-a")).getByRole("button", { name: "ANIMATE" }));
  expect(await screen.findByText(/Renderbox: 1 animation queued/)).toBeTruthy();
  expect(String((confirm.mock.calls[0] as unknown[])[0])).toMatch(/Animate 1 finished scene\?[\s\S]*Renderbox: 1 run/);
  const sync = calls.findIndex((c) => c.key === "content-sync" && c.query.includes("bench_runner=hub"));
  const post = calls.findIndex((c) => c.key === "api/runs" && c.method === "POST");
  expect(sync).toBeGreaterThanOrEqual(0);
  expect(post).toBeGreaterThan(sync);
  expect(calls[sync].query).toContain("bench_runner=hub");
  expect(calls[post].query).toContain("bench_runner=hub");
  expect(calls[post].body).toEqual({ task: "task-a~animate", contestant: "model-a", mode: "full", source_run: "ok-a" });
});

it("a declined confirm queues nothing", async () => {
  const calls = stub();
  vi.stubGlobal("confirm", vi.fn(() => false));
  await openResults();
  fireEvent.click(within(card("ok-a")).getByRole("button", { name: "ANIMATE" }));
  await new Promise((r) => setTimeout(r, 50));
  expect(calls.filter((c) => c.method === "POST")).toEqual([]);
});

it("ANIMATE SELECTED animates only the selected runs that can be, one request each, one confirm", async () => {
  const calls = stub();
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  await openResults();
  expect((screen.getByRole("button", { name: "ANIMATE SELECTED (0)" }) as HTMLButtonElement).disabled).toBe(true);
  for (const id of ["ok-a", "ok-b", "blank-a"]) fireEvent.click(within(card(id)).getByLabelText(`Select run ${id}`));
  fireEvent.click(screen.getByRole("button", { name: "ANIMATE SELECTED (2)" }));
  await waitFor(() => expect(calls.filter((c) => c.key === "api/runs" && c.method === "POST")).toHaveLength(2));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(String((confirm.mock.calls[0] as unknown[])[0])).toMatch(/Animate 2 finished scenes\?[\s\S]*Skipped 1: blank-a \(its hero render is blank/);
  expect(calls.filter((c) => c.key === "api/runs" && c.method === "POST").map((c) => (c.body as { source_run: string }).source_run).sort()).toEqual(["ok-a", "ok-b"]);
});

it("the run detail has ANIMATE for a source and a Source card for an animated run", async () => {
  stub();
  await openResults();
  const detailFor = (id: string) => ({ run_id: id, runner_id: "hub", published: false, metrics: id === "vrun" ? { task: "task-a~animate", status: "ok", variant: { kind: "animate", source_run_id: "ok-a", source_finished_at: "2026-11-30T00:00:00Z" } } : { task: "task-a", status: "ok" }, artifacts: { hero: null, turntable: [], glb: null, video: null } });
  const base = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
  const inner = base.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const m = /api\/dev\/runner\/api\/runs\/([^/?]+)(?:\?|$)/.exec(String(input));
    if (m && !init?.method) return json(detailFor(decodeURIComponent(m[1])));
    return inner(input, init);
  }));
  fireEvent.click(within(card("vrun")).getByRole("button", { name: "PREVIEW" }));
  const source = await screen.findByTestId("source-card");
  expect(within(source).getByRole("button", { name: /OPEN SOURCE r3/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "×" }));
  fireEvent.click(within(card("ok-a")).getByRole("button", { name: "PREVIEW" }));
  expect(await screen.findByTestId("animated-versions")).toBeTruthy();
  const dialog = document.querySelector("[class*=dialog]") as HTMLElement;
  expect(within(dialog).getByRole("button", { name: "ANIMATE" })).toBeTruthy();
});

it("sends the launch to the runner that made the run, even when another runner is the active one", async () => {
  const calls = stub([{ id: "loc", name: "This PC", url: "http://127.0.0.1:8766" }, { id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }], "loc");
  vi.stubGlobal("confirm", vi.fn(() => true));
  await openResults();
  fireEvent.click(within(card("ok-a")).getByRole("button", { name: "ANIMATE" }));
  await waitFor(() => expect(calls.some((c) => c.key === "api/runs" && c.method === "POST")).toBe(true));
  const post = calls.find((c) => c.key === "api/runs" && c.method === "POST")!;
  expect(post.query).toContain("bench_runner=hub");
  expect(post.body).toMatchObject({ source_run: "ok-a" });
  expect(calls.some((c) => c.key === "content-sync" && c.query.includes("bench_runner=hub"))).toBe(true);
});
