// User intent: pin the Run-tab matrix rows for animated variants: hidden until asked for, a cell that has no source to animate says
// why instead of queueing, and a variant queues together with its base for the same model.
// @vitest-environment jsdom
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
const CONTESTANTS = [{ slug: "model-a", model: "lab/model-a", harness: "raw", vision: true, reasoning: null }, { slug: "model-b", model: "lab/model-b", harness: "raw", vision: true, reasoning: null }];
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


it("variants stay out of the matrix until asked for; a cell without a source says why, and queues with its base", async () => {
  const calls = stub();
  render(<EvalWorkspace />);
  await screen.findByTitle(/model-a × task-a@v1/);
  expect(screen.queryByTitle(/task-a~animate/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /ANIMATED VARIANTS \(1\)/ }));
  // model-a has a finished task-a run: its variant cell is a normal, selectable cell
  const ok = await screen.findByTitle(/model-a × task-a~animate@v1/);
  expect(ok.tagName).toBe("BUTTON");
  // model-b has none: the cell is blocked and the reason is on it
  const blocked = (await screen.findAllByTestId("variant-blocked"))[0];
  expect(blocked.getAttribute("title")).toMatch(/model-b × task-a~animate: no finished task-a run by model-b to animate/);
  // selecting model-b's base cell unlocks its variant cell, and both queue
  fireEvent.click(screen.getByTitle(/model-b × task-a@v1/));
  const unlocked = await screen.findByTitle(/model-b × task-a~animate@v1/);
  fireEvent.click(unlocked);
  fireEvent.click(screen.getByRole("button", { name: /^QUEUE 2 RUNS/ }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.key.includes("batch"))).toBe(true));
  const post = calls.find((c) => c.key.includes("batch"))!;
  expect(post.body).toMatchObject({ contestants: ["model-b"] });
  expect([...((post.body as { tasks: string[] }).tasks)].sort()).toEqual(["task-a", "task-a~animate"]);
});

it("deselecting the base drops a variant selection that needs it", async () => {
  stub();
  render(<EvalWorkspace />);
  await screen.findByTitle(/model-a × task-a@v1/);
  fireEvent.click(screen.getByRole("button", { name: /ANIMATED VARIANTS/ }));
  fireEvent.click(await screen.findByTitle(/model-b × task-a@v1/));
  fireEvent.click(await screen.findByTitle(/model-b × task-a~animate@v1/));
  expect(screen.getByRole("button", { name: /^QUEUE 2 RUNS/ })).toBeTruthy();
  fireEvent.click(screen.getByTitle(/model-b × task-a@v1/));
  await waitFor(() => expect(screen.getAllByTestId("variant-blocked")).toHaveLength(1));
  expect((screen.getByRole("button", { name: /^QUEUE 0 RUNS/ }) as HTMLButtonElement).disabled).toBe(true);
});
