// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import EvalWorkspace from "./EvalWorkspace";

/** Queue reads carry done/done_since (queueReadPath); the fixtures key on the bare path. */
const bareKey = (key: string | undefined): string => (key ?? "").replace(/[?&]done(?:_since)?=[^&]*/g, "").replace(/^([^?]*)&/, "$1?");

vi.mock("./RunSlotStage", () => ({
  default: ({ artifacts, deliverable, defaultView }: { artifacts: { glbSrc: string | null; videoSrc: string | null; frames: string[]; splatSrc?: string | null; splatAuto?: boolean }; deliverable?: string; defaultView?: string }) => (
    <div data-testid="run-media-stage" data-splat={artifacts.splatSrc ?? ""} data-splat-auto={String(!!artifacts.splatAuto)} data-deliverable={deliverable ?? ""} data-default-view={defaultView ?? ""}>{[artifacts.glbSrc, artifacts.videoSrc, ...artifacts.frames].filter(Boolean).join("|")}</div>
  ),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.clear(); });

it("shows an actionable offline state", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ error: "runner service unavailable" }),
    { status: 502, headers: { "content-type": "application/json" } },
  )));
  render(<EvalWorkspace />);
  expect(await screen.findByText("RUNNER OFFLINE.")).toBeTruthy();
  expect(screen.getByText(/Open RUNNER CONNECTION above/)).toBeTruthy();
});

const matrixResponses: Record<string, unknown> = {
  "api/tasks": [
    { id: "task-a", title: "Task A", category: "scene", difficulty: 2, rigidity: 3, prompt_version: "v1" },
    { id: "task-b", title: "Task B", category: "scene", difficulty: 4, rigidity: 1, prompt_version: "v2" },
  ],
  "api/contestants": [
    { slug: "model-a", model: "lab/model-a", harness: "raw", vision: true, reasoning: null },
    { slug: "model-b", model: "lab/model-b", harness: "raw", vision: false, reasoning: null },
  ],
  "api/run-matrix": { cells: [
    { task: "task-a", contestant: "model-a", total: 2, successful: 1, failed: 1, current_prompt_version: "v1", current_total: 2, current_successful: 1, current_failed: 1, latest_run_id: "r", latest_status: "ok", latest_prompt_version: "v1" },
    { task: "task-b", contestant: "model-a", total: 1, successful: 1, failed: 0, current_prompt_version: "v2", current_total: 0, current_successful: 0, current_failed: 0, latest_run_id: "old", latest_status: "ok", latest_prompt_version: "v1" },
  ] },
  "api/queue": { running: null, pending: [], done: [], paused: null, counts: { pending: 0, done: 0, running: 0, total: 0 } },
  "api/runs": [
    { run_id: "r1", task: "task-a", model: "lab/model-a", slug: "model-a", status: "ok", done_declared: true,
      tool_calls: 5, cost_usd: 0.5, cached_tokens: null, tokens_in: 1000, tokens_out: 100, prompt_version: "v1",
      mode: "full", rep: 3, has_hero: false, published: false },
  ],
  "api/system-prompt": { id: "blender-bench", title: "Blender-Bench competition prompt", version: "v1" },
};

function stubMatrixFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    return new Response(JSON.stringify(matrixResponses[key]), { status: 200, headers: { "content-type": "application/json" } });
  }));
}

it("selecting a cell that already succeeded is skipped from the eligible count", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  // The task-a × model-a cell has a successful run: title carries the slug × id and status.
  const cell = screen.getByTitle(/model-a × task-a/);
  fireEvent.click(cell);
  await waitFor(() => expect(screen.getByText(/1 selected/)).toBeTruthy());
  // Skip-successful is on by default, so the completed pair is not eligible.
  expect(screen.getByText(/0 eligible/)).toBeTruthy();
  expect(screen.getByText(/1 complete/)).toBeTruthy();
  expect(screen.getByText("SYSTEM blender-bench@v1")).toBeTruthy();
});

it("shows Done cost in the cell and totals it by task, model, and matrix", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task A");

  expect(screen.getByTitle(/model-a × task-a/).textContent).toContain("$0.50");
  expect(screen.getByText("Task A").parentElement?.textContent).toContain("done $0.50");
  expect(screen.getByText("model-a").parentElement?.textContent).toContain("done $0.50");
  expect(screen.getByText(/^MODEL . EVAL/, { selector: "span" }).textContent).toContain("done $0.50");
  expect(screen.getByText("Task B").parentElement?.textContent).toContain("done $0.00");
});

it("marks an old-prompt success as outdated and eligible to rerun", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task B");

  const cell = screen.getByTitle(/model-a × task-b@v2 — outdated v1; latest is v2/);
  expect(cell.textContent).toContain("v1→v2");
  fireEvent.click(cell);
  await waitFor(() => expect(screen.getByText(/1 eligible/)).toBeTruthy());
  expect(screen.getByText("outdated prompt — rerun")).toBeTruthy();
});

it("toggling a model row selects every task cell for that model", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  // The row header checkbox for model-b toggles both task columns for that model.
  const rowToggle = screen.getByLabelText("Toggle model model-b");
  fireEvent.click(rowToggle);
  await waitFor(() => expect(screen.getByText(/2 selected/)).toBeTruthy());
  // Neither model-b pair has a successful run, so both remain eligible.
  expect(screen.getByText(/2 eligible/)).toBeTruthy();
});

it("marks animated tasks with the animation icon in the matrix, only on those columns", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace animatedTaskIds={["task-b"]} />);
  await screen.findByText("Task A");
  const head = (name: string) => screen.getByText(name).closest("th") as HTMLElement;
  expect(within(head("Task B")).getByRole("img", { name: /Animated task/ })).toBeTruthy();
  expect(within(head("Task A")).queryByRole("img", { name: /Animated task/ })).toBeNull();
});

it("switches modes, clears hidden selections, and renders unsupported cells as N/A", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  await waitFor(() => expect(screen.getByText(/2 selected/)).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: "3D-only" }));
  await waitFor(() => expect(screen.getByText(/0 selected/)).toBeTruthy());
  expect(screen.getAllByTitle(/does not support 3D-only mode/)).toHaveLength(4);
  expect((screen.getByLabelText("Toggle model model-b") as HTMLInputElement).disabled).toBe(true);
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

it("posts the selected mode and only supported tasks when queueing", async () => {
  const batchBodies: unknown[] = [];
  const order: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("/api/dev/runner-content-sync") && init?.method === "POST") {
      order.push("sync");
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>)["x-bench-dev"]).toBe("1");
      return jsonResponse({ synced: true, hash: "h", files: 7, runner: "http://runner" });
    }
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/batch") {
      order.push("batch");
      batchBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ enqueued: 2, skipped: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(matrixResponses[key]), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByRole("button", { name: "One-shot" }));
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  fireEvent.click(await screen.findByRole("button", { name: /QUEUE 2 RUNS/ }));

  await waitFor(() => expect(batchBodies).toHaveLength(1));
  expect(batchBodies[0]).toEqual({
    tasks: ["task-a", "task-b"], contestants: ["model-b"],
    skip_completed: true, mode: "oneshot",
  });
  expect(order).toEqual(["sync", "batch"]);
});

it("queues nothing when the content sync fails", async () => {
  const batches: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("/api/dev/runner-content-sync") && init?.method === "POST") {
      return jsonResponse({ error: "content upload refused (400): duplicate entry" }, 500);
    }
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/batch") batches.push(key);
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  fireEvent.click(await screen.findByRole("button", { name: /QUEUE \d+ RUNS?/ }));
  expect(await screen.findByText(/Content sync failed, nothing queued: content upload refused/)).toBeTruthy();
  expect(batches).toHaveLength(0);
});

it("the scope button on a header adds it to the active scope", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  expect(screen.queryByText(/^SCOPE:/)).toBeNull();
  // Press the primary ⊂ scope button on a model row header (not shift-click).
  fireEvent.click(screen.getAllByTitle("Add this model to the scope")[0]);
  await waitFor(() => expect(screen.getByText(/^SCOPE:/)).toBeTruthy());
});

it("keeps the workspace chrome and shows an empty state when filters match no tasks", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  // Both fixture tasks are difficulty 2 and 4; a difficulty-1 filter empties the
  // matrix. The first five 1-5 chips are the DIFF facet.
  fireEvent.click(screen.getAllByRole("button", { name: /^[1-5]$/ })[0]);
  await screen.findByText(/No tasks match the filters/);
  // Chrome (heading, tabs, actions) survives the empty matrix.
  expect(screen.getByText("MODEL × TASK MATRIX")).toBeTruthy();
  // Clearing restores the columns (there is a CLEAR FILTERS in both the filter
  // row and the empty-state message — either restores).
  fireEvent.click(screen.getAllByText("CLEAR FILTERS")[0]);
  await screen.findByText("Task A");
});

it("shows a console-unreachable empty state in the matrix when the runner is down", async () => {
  // A fresh Response per call — refresh() fans out several fetches and a shared
  // Response's body can only be read once.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(
    JSON.stringify({ error: "runner service unavailable at http://127.0.0.1:8766" }),
    { status: 502, headers: { "content-type": "application/json" } },
  )));
  render(<EvalWorkspace />);
  expect(await screen.findByText(/Console unreachable/)).toBeTruthy();
  // The offline message carries the unreachable origin (text spans a button, so
  // assert on the composed body text rather than a single element).
  expect(document.body.textContent).toContain("127.0.0.1:8766");
});

it("keeps the local library visible when the active runner is down", async () => {
  // Active = hub runner (unreachable); a loopback console is registered and up.
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({
        runners: [{ id: "hub", name: "Renderbox", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "local", url: "http://127.0.0.1:8766" }],
        active_id: "hub",
      });
    }
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    if (!query.includes("bench_runner=loc")) {
      return new Response(JSON.stringify({ error: "console unreachable: error sending request" }), { status: 502, headers: { "content-type": "application/json" } });
    }
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  // Tasks + contestants come from the local console, so the matrix still renders,
  expect(await screen.findByText("Task A")).toBeTruthy();
  // the dead runner is still named,
  expect(screen.getByText("RUNNER OFFLINE.")).toBeTruthy();
  // and RESULTS lists every runner's runs, the local console's included.
  fireEvent.click(screen.getByRole("button", { name: "RESULTS" }));
  expect(await screen.findByText("Full · r3")).toBeTruthy();
  // each result names its task by title with the id beside it
  const name = within(screen.getByTestId("task-name"));
  expect(name.getByText("Task A")).toBeTruthy();
  expect(name.getByText("task-a")).toBeTruthy();
  expect(document.body.textContent).toContain("Unreachable: Renderbox");
});

it("shows an est. spend figure on the launch button for the eligible selection", async () => {
  stubMatrixFetch();
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  // fieldCosts=[0.5]; model-b has no per-model history, so both pairs resolve
  // to the field-mean tier at $0.50 each → $1.00 total.
  await waitFor(() => expect(screen.getByRole("button", { name: /QUEUE 2 RUNS · est\. \$1\.00/ })).toBeTruthy());
});

it("reports a failed launch as an alert and names the runner a launch goes to", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) {
      return new Response(JSON.stringify({ runners: [{ id: "hub", name: "Renderbox", url: "https://hub.example/hub/r/x" }], active_id: "hub" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("/api/dev/runner-content-sync") && init?.method === "POST") {
      return new Response(JSON.stringify({ error: "hub unreachable" }), { status: 502, headers: { "content-type": "application/json" } });
    }
    const key = bareKey(url.split("/api/dev/runner/")[1]);
    return new Response(JSON.stringify(matrixResponses[key]), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  await waitFor(() => expect(screen.getByRole("button", { name: /^QUEUE \d+ RUN|^QUEUE 0 RUNS/ }).parentElement?.textContent).toContain("on Renderbox"));
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  fireEvent.click(await screen.findByRole("button", { name: /QUEUE 2 RUNS/ }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Content sync failed, nothing queued: hub unreachable");
  expect(alert.textContent).toContain("FAILED");
});

it("previews a result's 3D scene and animation video with the shared media stage", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    const body = key === "api/runs/r1" ? {
      run_id: "r1", published: false, metrics: { status: "ok", task: "task-a" },
      artifacts: { hero: "/runs/r1/renders/hero.png", turntable: [], glb: "/runs/r1/scene.glb", video: "/runs/r1/renders/animation.webm" },
    } : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  expect(await screen.findByText("Full · r3")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "PREVIEW" }));

  const stage = await screen.findByTestId("run-media-stage");
  expect(stage.textContent).toContain("/api/dev/runner/runs/r1/scene.glb");
  expect(stage.textContent).toContain("/api/dev/runner/runs/r1/renders/animation.webm");
});

it("the run detail knows a glb task from the task list when the splat feed has no row for it, so AUTO never opens the splat", async () => {
  const stages = { views: true, trained: true, lod: true, published: false };
  // The feed's task file lookup missed (deliverable null) but the console's task list says glb: the dialog must use that.
  const feedRow = { id: "r1", task: "task-a", slug: "m", stages, reached: null, hasScene: true, hasBlend: true, lodBytes: null, deliverable: null, autoReady: true };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/dev/splat-release")) return jsonResponse({ runs: [feedRow], runners: [] });
    const key = bareKey(url.split("/api/dev/runner/")[1]);
    if (key === "api/tasks") return jsonResponse([{ ...(matrixResponses["api/tasks"] as Record<string, unknown>[])[0], deliverable: "glb" }]);
    const body = key === "api/runs/r1" ? {
      run_id: "r1", published: false, metrics: { status: "ok", task: "task-a" },
      artifacts: { hero: "/runs/r1/renders/hero.png", turntable: [], glb: "/runs/r1/scene.glb", video: null },
    } : matrixResponses[key];
    return jsonResponse(body);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  expect(await screen.findByText("Full · r3")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "PREVIEW" }));
  const stage = await screen.findByTestId("run-media-stage");
  expect(stage.getAttribute("data-deliverable")).toBe("glb");
});

it("the run detail offers SPLAT for a run whose splat is local, and not for one that has none here", async () => {
  const stages = (lod: boolean) => ({ views: lod, trained: lod, lod, published: false });
  const row = (lod: boolean, over: Record<string, unknown> = {}) => ({ id: "r1", task: "task-a", slug: "m", stages: stages(lod), reached: null, hasScene: true, hasBlend: true, lodBytes: null, deliverable: "scene", ...over });
  const open = async (feedRow: Record<string, unknown>) => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/dev/splat-release")) return jsonResponse({ runs: [feedRow], runners: [] });
      const key = bareKey(url.split("/api/dev/runner/")[1]);
      const body = key === "api/runs/r1" ? {
        run_id: "r1", published: false, metrics: { status: "ok", task: "task-a" },
        artifacts: { hero: "/runs/r1/renders/hero.png", turntable: [], glb: null, video: null },
      } : matrixResponses[key];
      return jsonResponse(body);
    }));
    render(<EvalWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
    expect(await screen.findByText("Full · r3")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("splat-badge").textContent).not.toBe("SPLAT ?"));
    fireEvent.click(await screen.findByRole("button", { name: "PREVIEW" }));
    return screen.findByTestId("run-media-stage");
  };
  const local = await open(row(true, { autoReady: true, defaultView: "2d" }));
  expect(local.getAttribute("data-splat")).toBe("/api/splat/r1");
  expect(local.getAttribute("data-splat-auto")).toBe("true");
  expect(local.getAttribute("data-deliverable")).toBe("scene");
  expect(local.getAttribute("data-default-view")).toBe("2d");
  cleanup();
  const none = await open(row(false, { job: { id: "s1", state: "done", runner: "Renderbox", runnerId: "hub" } }));
  expect(none.getAttribute("data-splat")).toBe("");
  expect(none.getAttribute("data-splat-auto")).toBe("false");
});

it("confirms and deletes a single run result", async () => {
  let deleted = false;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/runs/r1" && init?.method === "DELETE") {
      deleted = true;
      return new Response(JSON.stringify({ run_id: "r1", deleted: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = key === "api/runs" && deleted ? [] : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("confirm", vi.fn(() => true));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByRole("button", { name: "DELETE" }));

  await screen.findByText("Deleted run r1.");
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/api/runs/r1") && init?.method === "DELETE")).toBe(true);
});

it("shows a quota pause and resumes the preserved queue", async () => {
  let resumed = false;
  const pausedQueue = {
    running: null,
    pending: [{ id: "j2", task: "task-b", contestant: "model-b", status: "pending", run_id: null, error: null, enqueued_iso: "" }],
    done: [],
    paused: { reason: "HTTP 403: Key limit exceeded (monthly limit).", job_id: "j1", paused_iso: "2026-07-15T12:00:00Z" },
    counts: { pending: 1, done: 0, running: 0, total: 1 },
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/queue/resume" && init?.method === "POST") {
      resumed = true;
      return new Response(JSON.stringify({ resumed: true, pending: 1 }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = key === "api/queue"
      ? (resumed ? { ...pausedQueue, paused: null } : pausedQueue)
      : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: /QUEUE \(1 PAUSED\)/ }));
  expect(await screen.findByText("QUEUE PAUSED.")).toBeTruthy();
  expect(document.body.textContent).toContain("Key limit exceeded");
  fireEvent.click(screen.getByRole("button", { name: "RESUME QUEUE" }));
  expect(await screen.findByText("Active runner queue resumed.")).toBeTruthy();
  expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/api/queue/resume") && init?.method === "POST")).toBe(true);
});

it("shows live tool, usage, cost, and elapsed progress for the running model", async () => {
  const runningQueue = {
    running: {
      id: "j1", task: "task-a", contestant: "model-a", mode: "3d", rep: 4,
      status: "running", run_id: "live-run", error: null,
      enqueued_iso: "", started_iso: "2026-07-15T12:00:00Z",
      progress: {
        elapsed_s: 72, activity: "Running execute_blender_code", current_tool: "execute_blender_code",
        tool_calls: 3, tool_call_budget: 5, llm_calls: 2, tokens_in: 2200, tokens_out: 500, cost_usd: 0.0325,
      },
    },
    pending: [], done: [], paused: null,
    counts: { pending: 0, done: 0, running: 1, total: 1 },
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    const body = key === "api/queue" ? runningQueue : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));

  expect(await screen.findByText("Running execute_blender_code")).toBeTruthy();
  expect(screen.getByText("3D-only · r4")).toBeTruthy();
  expect(screen.getByText("1m 12s")).toBeTruthy();
  expect(screen.getByText("3 / 5 tool calls")).toBeTruthy();
  expect(screen.getByText("2 model turns")).toBeTruthy();
  expect(screen.getByText("2,200 in / 500 out")).toBeTruthy();
  expect(screen.getByText("$0.03 so far")).toBeTruthy();
});

it("says the live cost is unknown, not pending, once a call went unpriced", async () => {
  const runningQueue = {
    running: {
      id: "j1", task: "task-a", contestant: "model-a", mode: "full", rep: 1,
      status: "running", run_id: "live-run", error: null,
      enqueued_iso: "", started_iso: "2026-07-15T12:00:00Z",
      progress: {
        elapsed_s: 10, activity: "Model responded", current_tool: null,
        tool_calls: 1, tool_call_budget: 5, llm_calls: 2, tokens_in: 2200, tokens_out: 500,
        cost_usd: null, cost_unknown: true,
      },
    },
    pending: [], done: [], paused: null,
    counts: { pending: 0, done: 0, running: 1, total: 1 },
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    const body = key === "api/queue" ? runningQueue : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));

  expect(await screen.findByText("cost unknown")).toBeTruthy();
  expect(screen.queryByText("cost pending")).toBeNull();
});

it("surfaces the model wait with elapsed time while a call is in flight", async () => {
  const waitingQueue = {
    running: {
      id: "j1", task: "task-a", contestant: "model-a", mode: "full", rep: 1,
      status: "running", run_id: "live-run", error: null,
      enqueued_iso: "", started_iso: "2026-07-15T12:00:00Z",
      progress: {
        elapsed_s: 492, activity: "Waiting on model response", waiting_on_model_s: 200,
        phase: "modeling", current_tool: null, tool_calls: 0, tool_call_budget: 5,
        llm_calls: 0, tokens_in: null, tokens_out: null, cost_usd: null,
      },
    },
    pending: [], done: [], paused: null,
    counts: { pending: 0, done: 0, running: 1, total: 1 },
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    const body = key === "api/queue" ? waitingQueue : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));

  expect(await screen.findByText("Waiting on model response · 3m 20s")).toBeTruthy();
  expect(screen.getByText("0 model turns")).toBeTruthy();
  expect(screen.queryByText("capture outputs", { exact: false })).toBeNull();
});

it("confirms and requests cancellation for the active Blender job", async () => {
  const runningQueue = {
    running: {
      id: "j1", task: "task-a", contestant: "model-a", mode: "full", rep: 1,
      status: "running", run_id: "live-run", error: null, cancellable: true,
      enqueued_iso: "", started_iso: "2026-07-15T12:00:00Z",
      progress: {
        elapsed_s: 10, activity: "Running execute_blender_code",
        current_tool: "execute_blender_code", tool_calls: 1,
        tool_call_budget: 5, llm_calls: 1, tokens_in: 100,
        tokens_out: 20, cost_usd: 0.01,
      },
    },
    pending: [], done: [], paused: null,
    counts: { pending: 0, done: 0, running: 1, total: 1 },
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/queue/cancel" && init?.method === "POST") {
      return new Response(
        JSON.stringify({ job_id: "j1", accepted: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const body = key === "api/queue" ? runningQueue : matrixResponses[key];
    return new Response(JSON.stringify(body), {
      status: 200, headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("confirm", vi.fn(() => true));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));

  fireEvent.click(await screen.findByRole("button", { name: "STOP CURRENT" }));

  expect(await screen.findByText("Cancellation requested for j1 on Active runner.")).toBeTruthy();
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(
    ([url, init]) => String(url).endsWith("/api/queue/cancel") && init?.method === "POST",
  )).toBe(true);
});

it("does not offer stop when the active phase is not cancellable", async () => {
  const finalizingQueue = {
    running: {
      id: "j1", task: "task-a", contestant: "model-a", mode: "full", rep: 1,
      status: "running", run_id: "live-run", error: null, cancellable: false,
      enqueued_iso: "", started_iso: "2026-07-15T12:00:00Z",
      progress: {
        elapsed_s: 10, activity: "Finalizing scene and captures",
        current_tool: null, tool_calls: 1, tool_call_budget: 5, llm_calls: 1,
        tokens_in: 100, tokens_out: 20, cost_usd: 0.01,
      },
    },
    pending: [], done: [], paused: null,
    counts: { pending: 0, done: 0, running: 1, total: 1 },
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    const body = key === "api/queue" ? finalizingQueue : matrixResponses[key];
    return new Response(JSON.stringify(body), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));

  expect(screen.queryByRole("button", { name: "STOP CURRENT" })).toBeNull();
});

it("encodes a non-raw adapter in the contestant slug for the current API", async () => {
  const contestantBodies: unknown[] = [];
  const writeUrls: string[] = [];
  const syncUrls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({
        runners: [{ id: "hub", url: "https://hub.example/hub/r/x" }, { id: "loc", url: "http://127.0.0.1:8765" }],
        active_id: "hub",
      });
    }
    if (url.startsWith("/api/dev/runner-content-sync") && init?.method === "POST") {
      syncUrls.push(url);
      return jsonResponse({ synced: true, hash: "h", files: 7, runner: "https://hub.example" });
    }
    const key = bareKey(url.split("/api/dev/runner/")[1])?.split("?")[0];
    if (key === "api/contestants" && init?.method === "POST") {
      writeUrls.push(url);
      contestantBodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ slug: "opencode/new-model" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = key?.startsWith("api/models") ? [] : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "MODELS" }));
  fireEvent.change(screen.getByLabelText("MODEL ID"), { target: { value: "lab/new-model" } });
  fireEvent.change(screen.getByLabelText("SLUG"), { target: { value: "new-model" } });
  fireEvent.change(screen.getByLabelText("HARNESS"), { target: { value: "opencode" } });
  fireEvent.click(screen.getByRole("button", { name: "ADD CONTESTANT" }));

  await waitFor(() => expect(contestantBodies).toHaveLength(1));
  expect(contestantBodies[0]).toMatchObject({ slug: "opencode/new-model", model: "lab/new-model" });
  expect(contestantBodies[0]).not.toHaveProperty("harness");
  // Written through the local console (source of truth), then the remote active runner is synced.
  expect(writeUrls).toEqual(["/api/dev/runner/api/contestants?bench_runner=loc"]);
  await waitFor(() => expect(syncUrls).toEqual(["/api/dev/runner-content-sync?bench_runner=hub"]));
});

it("selects and batch deletes run results with one confirmation", async () => {
  const initialRuns = matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>;
  const runs = [...initialRuns, { ...initialRuns[0], run_id: "r2", status: "error" }];
  let deleted = false;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/runs/delete-batch" && init?.method === "POST") {
      deleted = true;
      return new Response(JSON.stringify({ deleted: ["r1", "r2"], errors: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = key === "api/runs" ? (deleted ? [] : runs) : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("confirm", vi.fn(() => true));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByRole("button", { name: "SELECT ALL" }));
  fireEvent.click(screen.getByRole("button", { name: "DELETE SELECTED (2)" }));

  expect(await screen.findByText("Deleted 2 runs.")).toBeTruthy();
  expect(window.confirm).toHaveBeenCalledOnce();
  const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/api/runs/delete-batch"));
  expect(JSON.parse(String(call?.[1]?.body)).run_ids.sort()).toEqual(["r1", "r2"]);
});

it("queues optimize-glb for the selected runs through the generic jobs route", async () => {
  const initialRuns = matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>;
  const runs = [...initialRuns, { ...initialRuns[0], run_id: "r2" }];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/jobs" && init?.method === "POST") {
      return new Response(JSON.stringify({ jobs: [{ id: "j1" }, { id: "j2" }], deduped: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(key === "api/runs" ? runs : matrixResponses[key]), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByRole("button", { name: "SELECT ALL" }));
  fireEvent.click(screen.getByRole("button", { name: "OPTIMIZE GLB (2)" }));

  expect(await screen.findByText(/optimize-glb — .*queued 2/)).toBeTruthy();
  const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/jobs"));
  const body = JSON.parse(String(call?.[1]?.body));
  expect(body).toMatchObject({ type: "optimize-glb" });
  expect(body.subject.runs.sort()).toEqual(["r1", "r2"]);
});

it("every runner: optimize-glb goes to the remote holder, local-only runs stay local and a failing runner doesn't hide the others", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const synced = { ...base, run_id: "synced__s__r1__20261116-010000" };
  const localOnly = { ...base, run_id: "localonly__s__r1__20261115-010000" };
  const posts: Array<{ runner: string; runs: string[] }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({
        runners: [{ id: "hub", name: "Renderbox", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "local", url: "http://127.0.0.1:8766" }],
        active_id: "loc",
      });
    }
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    const runner = /bench_runner=(\w+)/.exec(query)?.[1] ?? "loc";
    if (key === "api/jobs" && init?.method === "POST") {
      posts.push({ runner, runs: JSON.parse(String(init.body)).subject.runs });
      return runner === "loc"
        ? new Response(JSON.stringify({ error: "node missing" }), { status: 409, headers: { "content-type": "application/json" } })
        : jsonResponse({ jobs: [{ id: "j1" }], deduped: false });
    }
    if (key === "api/runs") return jsonResponse(runner === "hub" ? [synced] : [synced, localOnly]);
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByRole("button", { name: "SELECT ALL" }));
  fireEvent.click(screen.getByRole("button", { name: "OPTIMIZE GLB (2)" }));

  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts).toContainEqual({ runner: "hub", runs: [synced.run_id] });
  expect(posts).toContainEqual({ runner: "loc", runs: [localOnly.run_id] });
  const notice = await screen.findByText(/optimize-glb —/);
  expect(notice.textContent).toContain("Renderbox: queued 1");
  expect(notice.textContent).toContain("local: node missing");
});

it("FINISH shows only on finishable runs and queues eval-resume on the runner that holds the run", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const stuck = { ...base, run_id: "stuck__model-a__r1__20261130-010000", status: "ok", done_declared: false, resumable: true, resume_count: 1 };
  const finished = { ...base, run_id: "done__model-a__r1__20261130-020000", resumable: false };
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const [key] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    if (key.endsWith("/resume") && init?.method === "POST") {
      posts.push(key);
      return jsonResponse({ id: "j9", position: 2, deduped: false });
    }
    if (key === "api/runs") return jsonResponse([stuck, finished]);
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  const buttons = await screen.findAllByRole("button", { name: "FINISH" });
  expect(buttons).toHaveLength(1); // the finished run has none
  expect(screen.getByText("CONTINUED ×1")).toBeTruthy();
  fireEvent.click(buttons[0]);
  expect(await screen.findByText(/finish queued for stuck__model-a__r1__20261130-010000 \(position 2\)/)).toBeTruthy();
  expect(posts).toEqual(["api/runs/stuck__model-a__r1__20261130-010000/resume"]);
});

function limitRuns() {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const limit = { ...base, status: "ok", done_declared: false, stop_reason: "time", model_time_s: 1830, time_limit_s: 1800, tool_call_limit: 150, duration_s: 2225, finished_at: "2026-11-30T03:30:00+00:00" };
  return {
    a: { ...limit, run_id: "alpha__model-a__r1__20261130-010000", task: "task-a", resumable: true, last_resume_outcome: { outcome: "hang", rolled_back: true, at: "2026-11-30T05:00:00+00:00" } },
    b: { ...limit, run_id: "beta__model-a__r1__20261130-020000", task: "task-b", resumable: true },
    old: { ...limit, run_id: "gamma__model-a__r1__20261129-020000", task: "task-b", resumable: false, resume_blocker: "its transcript predates model-call records" },
    calls: { ...limit, run_id: "delta__model-a__r1__20261128-020000", stop_reason: "tool_calls", resumable: false },
    fine: { ...base, run_id: "fine__model-a__r1__20261127-020000", stop_reason: "done", model_time_s: 300, time_limit_s: 1800 },
  };
}

it("marks runs that hit a limit and shows working time against it, only on those runs", async () => {
  const r = limitRuns();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const [key] = (bareKey(String(input).split("/api/dev/runner/")[1]) ?? "").split("?");
    return jsonResponse(key === "api/runs" ? [r.a, r.calls, r.fine] : matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  expect(await screen.findByText("OUT OF TIME")).toBeTruthy();
  expect(screen.getByText("OUT OF TOOL CALLS")).toBeTruthy();
  expect(screen.getAllByText("31 / 30 min").length).toBe(2);
  expect(screen.getByText("5 / 30 min")).toBeTruthy(); // a run that finished still shows its working time, no marker
});

it("OUT OF TIME view lists limit-stopped runs with why-not and finishes the selected ones on their own runners", async () => {
  const r = limitRuns();
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({
        runners: [{ id: "hub", name: "Renderbox", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "local", url: "http://127.0.0.1:8766" }],
        active_id: "loc",
      });
    }
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    const runner = /bench_runner=(\w+)/.exec(query)?.[1] ?? "loc";
    if (key.endsWith("/resume") && init?.method === "POST") {
      posts.push(`${runner}:${key.split("/")[2]}`);
      return jsonResponse({ id: "j", position: 1, deduped: false });
    }
    // alpha lives on the hub, beta on the local runner
    if (key === "api/runs") return jsonResponse(runner === "hub" ? [r.a, r.old, r.fine] : [r.b, r.calls]);
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByRole("button", { name: /OUT OF TIME \(4\)/ }));
  const rows = await screen.findAllByTestId("out-of-time-row");
  expect(rows).toHaveLength(4); // the finished run is not listed
  const oldRow = rows.find((row) => row.querySelector('[title^="gamma"]'))!;
  expect(within(oldRow).getByText(/predates model-call records/)).toBeTruthy();
  expect((within(oldRow).getByRole("button", { name: "FINISH" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(oldRow).getByText(/31 \/ 30 min/)).toBeTruthy();
  // a failed FINISH attempt is reported, and the run stays finishable
  const alphaRow = rows.find((row) => row.querySelector('[title^="alpha"]'))!;
  expect(within(alphaRow).getByText(/Last FINISH attempt ended hang and was rolled back: the run is as it was/)).toBeTruthy();
  expect((within(alphaRow).getByRole("button", { name: "FINISH" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: /SELECT ALL THAT CAN FINISH \(2\)/ }));
  fireEvent.click(screen.getByRole("button", { name: "FINISH SELECTED (2)" }));
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts.sort()).toEqual(["hub:alpha__model-a__r1__20261130-010000", "loc:beta__model-a__r1__20261130-020000"]);
});

function twoRunnerRegistry() {
  return jsonResponse({
    runners: [{ id: "hub", name: "Renderbox", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "local", url: "http://127.0.0.1:8766" }],
    active_id: "loc",
  });
}

it("an OUT OF TIME run held by a runner too old to finish runs says so, on the card and in the detail view", async () => {
  const r = limitRuns();
  const { resumable: _drop, resume_blocker: _blocker, ...oldRow } = r.b as Record<string, unknown>; // an old console sends neither field
  const synced = { ...r.b, resumable: false, resume_blocker: null, synced_from: "hub" }; // the dev PC's copy
  const metricsOnly = { ...synced };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) return twoRunnerRegistry();
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    const runner = /bench_runner=(\w+)/.exec(query)?.[1] ?? "loc";
    if (key === `api/runs/${r.b.run_id}`) {
      return jsonResponse({ run_id: r.b.run_id, published: false, metrics: metricsOnly, artifacts: { hero: null, turntable: [], glb: null, video: null } });
    }
    if (key === "api/runs") return jsonResponse(runner === "hub" ? [{ ...oldRow, stop_reason: undefined }] : [synced]);
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  const reason = await screen.findByTestId("finish-reason");
  expect(reason.textContent).toContain("Renderbox runs an older version that cannot finish runs yet; it can finish this after it updates");
  const finish = screen.getByRole("button", { name: "FINISH" }) as HTMLButtonElement;
  expect(finish.disabled).toBe(true);
  expect(finish.title).toContain("older version");
  // the OUT OF TIME view says the same
  fireEvent.click(await screen.findByRole("button", { name: /OUT OF TIME \(1\)/ }));
  const row = await screen.findByTestId("out-of-time-row");
  expect(within(row).getByText(/Renderbox runs an older version/)).toBeTruthy();
  expect((within(row).getByRole("button", { name: "FINISH" }) as HTMLButtonElement).disabled).toBe(true);
  // and so does the detail view
  fireEvent.click(screen.getByRole("button", { name: /ALL RUNS/ }));
  fireEvent.click(await screen.findByRole("button", { name: "PREVIEW" }));
  const strip = await screen.findByTestId("run-limit-info");
  expect(strip.textContent).toContain("Cannot be finished: Renderbox runs an older version");
});

it("the local runner's runs and OUT OF TIME markers show without waiting for the all-runners pass", async () => {
  const r = limitRuns();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) return twoRunnerRegistry();
    if (url.startsWith("/api/dev/runs-unified")) {
      await gate; // the slowest runner (a hub round trip) is still answering
      return jsonResponse({ runs: [], runnerStatus: [], listings: [
        { id: "hub", name: "Renderbox", url: "https://hub.example/hub/r/x", reachable: true, runs: [{ ...r.a, run_id: "from-the-hub__model-a__r1__20261130-030000", resumable: true }] },
        { id: "loc", name: "local", url: "http://127.0.0.1:8766", reachable: true, runs: [r.b] },
      ] });
    }
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    const runner = /bench_runner=(\w+)/.exec(query)?.[1] ?? "loc";
    if (key === "api/runs") return jsonResponse(runner === "loc" ? [r.b] : []);
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  expect(await screen.findByText("OUT OF TIME")).toBeTruthy(); // from the local listing alone
  expect(document.body.textContent).not.toContain("from-the-hub__model-a");
  release();
  await waitFor(() => expect(document.body.textContent).toContain("from-the-hub__model-a"));
  expect(document.body.textContent).toContain(r.b.run_id); // the fleet answer keeps the local run
});

it("the run detail leads with the limit marker, working time and a FINISH RUN button", async () => {
  const run = limitRuns().a;
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const [key] = (bareKey(String(input).split("/api/dev/runner/")[1]) ?? "").split("?");
    if (key.endsWith("/resume") && init?.method === "POST") { posts.push(key); return jsonResponse({ id: "j", position: 1, deduped: false }); }
    if (key === `api/runs/${run.run_id}`) {
      return jsonResponse({ run_id: run.run_id, published: false, metrics: run, artifacts: { hero: null, turntable: [], glb: null, video: null } });
    }
    return jsonResponse(key === "api/runs" ? [run] : matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByRole("button", { name: "PREVIEW" }));
  const strip = await screen.findByTestId("run-limit-info");
  expect(strip.textContent).toContain("OUT OF TIME");
  expect(strip.textContent).toContain("Worked 31 / 30 min · 5 / 150 calls · 37 min total with capture");
  fireEvent.click(within(strip).getByRole("button", { name: "FINISH RUN" }));
  await waitFor(() => expect(posts).toEqual([`api/runs/${run.run_id}/resume`]));
});

it("FINISH names the runner's refusal instead of failing silently", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const stuck = { ...base, run_id: "stuck__model-a__r1__20261130-010000", resumable: true };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const [key] = (bareKey(String(input).split("/api/dev/runner/")[1]) ?? "").split("?");
    if (key.endsWith("/resume") && init?.method === "POST") return jsonResponse({ error: "run has a job queued or running (splat)" }, 409);
    return jsonResponse(key === "api/runs" ? [stuck] : matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByRole("button", { name: "FINISH" }));
  expect(await screen.findByText(/run has a job queued or running \(splat\)/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "FINISH" })).toBeTruthy(); // still offered once the failure is shown
});

// --- Queue operator controls --------------------------------------------
// A one-pending, not-paused queue: PAUSE QUEUE is enabled and REMOVE / CLEAR
// PENDING act on the single pending job.
const pendingJob = {
  id: "j2", task: "task-b", contestant: "model-b",
  status: "pending", run_id: null, error: null, enqueued_iso: "",
};
const activeQueue = {
  running: null, pending: [pendingJob], done: [], paused: null,
  counts: { pending: 1, done: 0, running: 0, total: 1 },
};

// Serve a fixed queue for api/queue and the shared matrix fixtures for the rest,
// letting a per-test handler intercept the mutating endpoint under test.
function stubQueueFetch(
  queue: unknown,
  handler?: (key: string, init?: RequestInit) => Response | undefined,
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    const intercept = handler?.(key, init);
    if (intercept) return intercept;
    const body = key === "api/queue" ? queue : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const jsonOk = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

it("offers PAUSE QUEUE for an active queue and posts a pause request", async () => {
  const fetchMock = stubQueueFetch(activeQueue, (key, init) =>
    key === "api/queue/pause" && init?.method === "POST"
      ? jsonOk({ paused: true, after_current: false })
      : undefined,
  );
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));
  // Not paused → the toggle shows PAUSE, not RESUME.
  expect(screen.queryByRole("button", { name: "RESUME QUEUE" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "PAUSE QUEUE" }));

  expect(await screen.findByText("Active runner queue paused.")).toBeTruthy();
  expect(fetchMock.mock.calls.some(
    ([url, init]) => String(url).endsWith("/api/queue/pause") && init?.method === "POST",
  )).toBe(true);
});

it("swaps PAUSE for RESUME while the queue is paused", async () => {
  const pausedQueue = {
    ...activeQueue,
    paused: { reason: "Operator paused.", job_id: null, paused_iso: "", kind: "manual", after_current: false },
  };
  stubQueueFetch(pausedQueue);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1 PAUSED)" }));

  expect(await screen.findByRole("button", { name: "RESUME QUEUE" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "PAUSE QUEUE" })).toBeNull();
});

it("labels an after-current pause distinctly and omits the error hint for a manual pause", async () => {
  const pausingQueue = {
    running: { id: "j1", task: "task-a", contestant: "model-a", mode: "full", rep: 1, status: "running", run_id: "live", error: null, enqueued_iso: "", started_iso: "" },
    pending: [pendingJob], done: [],
    paused: { reason: "Operator paused.", job_id: "j1", paused_iso: "", kind: "manual", after_current: true },
    counts: { pending: 1, done: 0, running: 1, total: 2 },
  };
  stubQueueFetch(pausingQueue);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1 PAUSED)" }));

  expect(await screen.findByText("QUEUE PAUSING AFTER CURRENT RUN.")).toBeTruthy();
  expect(screen.queryByText("QUEUE PAUSED.")).toBeNull();
  // Manual pauses carry no "resolve the issue" hint — that is error-only.
  expect(document.body.textContent).not.toContain("Resolve the issue shown above");
});

it("shows the resolution hint only for an error-kind pause", async () => {
  const erroredQueue = {
    ...activeQueue,
    paused: { reason: "HTTP 403: Key limit exceeded.", job_id: "j1", paused_iso: "", kind: "error", after_current: false },
  };
  stubQueueFetch(erroredQueue);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1 PAUSED)" }));

  expect(await screen.findByText("QUEUE PAUSED.")).toBeTruthy();
  expect(document.body.textContent).toContain("Resolve the issue shown above, then resume.");
});

it("removes a pending run via DELETE after confirmation", async () => {
  const fetchMock = stubQueueFetch(activeQueue, (key, init) =>
    key === "api/queue/pending/j2" && init?.method === "DELETE"
      ? jsonOk({ removed: "j2" })
      : undefined,
  );
  vi.stubGlobal("confirm", vi.fn(() => true));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));
  fireEvent.click(await screen.findByRole("button", { name: "REMOVE task-b FROM QUEUE" }));

  expect(await screen.findByText("Removed pending run j2 on Active runner.")).toBeTruthy();
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(
    ([url, init]) => String(url).endsWith("/api/queue/pending/j2") && init?.method === "DELETE",
  )).toBe(true);
});

it("does not remove a pending run when the confirm is declined", async () => {
  const fetchMock = stubQueueFetch(activeQueue);
  vi.stubGlobal("confirm", vi.fn(() => false));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));
  fireEvent.click(await screen.findByRole("button", { name: "REMOVE task-b FROM QUEUE" }));

  expect(window.confirm).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(
    ([url, init]) => String(url).includes("/api/queue/pending/") && init?.method === "DELETE",
  )).toBe(false);
});

it("clears the pending queue via POST after confirmation", async () => {
  const fetchMock = stubQueueFetch(activeQueue, (key, init) =>
    key === "api/queue/clear" && init?.method === "POST" ? jsonOk({ cleared: 1 }) : undefined,
  );
  vi.stubGlobal("confirm", vi.fn(() => true));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));
  fireEvent.click(await screen.findByRole("button", { name: "CLEAR PENDING" }));

  expect(await screen.findByText("Removed 1 pending run on Active runner.")).toBeTruthy();
  expect(window.confirm).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(
    ([url, init]) => String(url).endsWith("/api/queue/clear") && init?.method === "POST",
  )).toBe(true);
});

it("does not clear the pending queue when the confirm is declined", async () => {
  const fetchMock = stubQueueFetch(activeQueue);
  vi.stubGlobal("confirm", vi.fn(() => false));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));
  fireEvent.click(await screen.findByRole("button", { name: "CLEAR PENDING" }));

  expect(window.confirm).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(
    ([url, init]) => String(url).endsWith("/api/queue/clear") && init?.method === "POST",
  )).toBe(false);
});

it("renders capture-phase progress with a counts line, percent-driven bar, and idle warning", async () => {
  const capturingQueue = {
    running: {
      id: "j1", task: "task-a", contestant: "model-a", mode: "3d", rep: 2,
      status: "running", run_id: "live", error: null, cancellable: false,
      enqueued_iso: "", started_iso: "2026-07-15T12:00:00Z",
      progress: {
        elapsed_s: 40, activity: "Capturing turntable", current_tool: null,
        tool_calls: 6, tool_call_budget: 8, llm_calls: 3, tokens_in: 1000, tokens_out: 200, cost_usd: 0.02,
        phase: "capture", capture_stage: "turntable",
        capture_completed: 2, capture_total: 5, capture_percent: 40, idle_s: 200,
      },
    },
    pending: [], done: [], paused: null,
    counts: { pending: 0, done: 0, running: 1, total: 1 },
  };
  stubQueueFetch(capturingQueue);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));

  // Phase pill reflects the reported phase, uppercased.
  expect(await screen.findByText("CAPTURE")).toBeTruthy();
  // Capture-output counts line replaces the tool-call bar semantics.
  expect(screen.getByText(/2 \/ 5 capture outputs · 40%/)).toBeTruthy();
  // The bar is driven by capture_percent, not the tool-call budget.
  const track = screen.getByLabelText("2 of 5 capture outputs complete");
  expect(track.querySelector("i")?.getAttribute("style")).toContain("width: 40%");
  // idle_s over the 180s threshold flags the idle span.
  const idle = screen.getByText("last output 3m 20s ago");
  expect(idle.className).toMatch(/idleWarn/);
});

it("SYNC NOW kicks the background run sync and points at the strip", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/dev/run-sync") && init?.method === "POST") {
      return jsonOk({ kicked: true, engine: "running", runners: [], last_cycle_iso: null });
    }
    if (url.endsWith("/api/dev/run-sync")) {
      return jsonOk({
        engine: "running",
        last_cycle_iso: null,
        runners: [{ id: "a", name: "Renderbox", via: "lan", why: "", queue: 2, current: { run_id: "r9", bytes_done: 1048576, bytes_total: 5242880 }, last_error: null, conflicts: 0, synced: 0 }],
      });
    }
    const key = bareKey(url.split("/api/dev/runner/")[1]);
    return jsonOk(matrixResponses[key]);
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  // The old PULL FROM RUNNER button is gone.
  expect(screen.queryByRole("button", { name: "PULL FROM RUNNER" })).toBeNull();
  // The strip shows per-runner transport and the in-flight run.
  expect(await screen.findByText(/SYNC · Renderbox/)).toBeTruthy();
  expect(screen.getByText("LAN")).toBeTruthy();
  expect(screen.getByText(/r9 · 1\.0 MB \/ 5\.0 MB/)).toBeTruthy();

  fireEvent.click(await screen.findByRole("button", { name: "SYNC NOW" }));

  expect(await screen.findByText(/Sync started/)).toBeTruthy();
  const post = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith("/api/dev/run-sync") && init?.method === "POST");
  expect(post).toBeTruthy();
  expect(new Headers(post![1]!.headers).get("x-bench-dev")).toBe("1");
});

it("does not flag the idle span while output is recent", async () => {
  const busyQueue = {
    running: {
      id: "j1", task: "task-a", contestant: "model-a", mode: "full", rep: 1,
      status: "running", run_id: "live", error: null, cancellable: false,
      enqueued_iso: "", started_iso: "2026-07-15T12:00:00Z",
      progress: {
        elapsed_s: 30, activity: "Running execute_blender_code", current_tool: "execute_blender_code",
        tool_calls: 2, tool_call_budget: 8, llm_calls: 2, tokens_in: 500, tokens_out: 100, cost_usd: 0.01,
        phase: "modeling", idle_s: 100,
      },
    },
    pending: [], done: [], paused: null,
    counts: { pending: 0, done: 0, running: 1, total: 1 },
  };
  stubQueueFetch(busyQueue);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "QUEUE (1)" }));

  const idle = await screen.findByText("last output 1m 40s ago");
  // Under the threshold the warn class is absent (className stays empty).
  expect(idle.className).toBe("");
});

it("labels each Models-tab contestant with the route the runner reports for it", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    const body = key === "api/contestants"
      ? [
          { slug: "claude-x", model: "anthropic/claude-x", harness: "raw", vision: true, reasoning: null, provider_route: "anthropic" },
          { slug: "luna", model: "openai/gpt-5.6-luna", harness: "raw", vision: true, reasoning: null, provider_route: "openai" },
          // An openai/* id the OpenAI API lacks: the runner says OpenRouter, and the web
          // never second-guesses it from the prefix.
          { slug: "oss", model: "openai/gpt-oss-120b", harness: "raw", vision: false, reasoning: null, provider_route: "openrouter" },
          // A runner too old to report routes: no badge rather than a guess.
          { slug: "model-a", model: "lab/model-a", harness: "raw", vision: false, reasoning: null },
        ]
      : key?.startsWith("api/models") ? [] : matrixResponses[key];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "MODELS" }));

  expect(await screen.findByText("Anthropic API")).toBeTruthy();
  expect(screen.getByText("OpenAI API")).toBeTruthy();
  expect(screen.getAllByText("OpenRouter")).toHaveLength(1);
});


// --- Every runner on one page: runner marks, the RUNNER filter, per-runner queues ----------------

it("shows every runner's queue and runs with a runner mark, filters them, and targets actions at the row's runner", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const hubQueue = {
    running: { id: "h1", task: "task-a", contestant: "model-a", mode: "full", rep: 1, status: "running", run_id: null, error: null, enqueued_iso: "" },
    pending: [{ id: "h2", task: "task-b", contestant: "model-a", mode: "full", rep: 1, status: "pending", run_id: null, error: null, enqueued_iso: "" }],
    done: [], paused: null, counts: { pending: 1, done: 0, running: 1, total: 2 },
  };
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({
        runners: [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766" }],
        active_id: "hub",
      });
    }
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    const runner = /bench_runner=(\w+)/.exec(query)?.[1] ?? "hub";
    if (init?.method === "POST") { posts.push(`${key}@${runner}`); return jsonResponse({ paused: true, after_current: true }); }
    if (key === "api/queue") return runner === "loc" ? jsonResponse({ error: "console unreachable" }, 502) : jsonResponse(hubQueue);
    if (key === "api/runs") {
      return jsonResponse(runner === "hub"
        ? [{ ...base, run_id: "made-on-hub__m__r1__20261120-010000" }, { ...base, run_id: "synced__m__r1__20261119-010000" }]
        : [{ ...base, run_id: "made-here__m__r1__20261118-010000" }, { ...base, run_id: "synced__m__r1__20261119-010000", synced_from: "hub" }]);
    }
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  const bar = await screen.findByRole("group", { name: "Runner filter" });
  await waitFor(() => expect(bar.textContent).toContain("Renderbox · launch target"));
  await waitFor(() => expect(within(bar).getByRole("button", { name: /^Local/ }).textContent).toContain("unreachable"));
  expect(within(bar).getByRole("button", { name: /^All/ }).getAttribute("aria-pressed")).toBe("true");

  // Queues: one group per runner, each with its own counts; the dead one says so.
  fireEvent.click(screen.getByRole("button", { name: "QUEUE (2)" }));
  const hub = await screen.findByRole("region", { name: "Renderbox queue" });
  expect(hub.textContent).toContain("1 running · 1 pending");
  expect((await screen.findByRole("region", { name: "Local queue" })).textContent).toContain("Local is unreachable.");
  fireEvent.click(within(hub).getByRole("button", { name: "PAUSE QUEUE" }));
  await waitFor(() => expect(posts).toContain("api/queue/pause@hub"));

  // Results: every run carries the runner it was made on, a synced copy included.
  fireEvent.click(screen.getByRole("button", { name: "RESULTS" }));
  await waitFor(() => expect(document.body.textContent).toContain("made-here__m__r1__20261118-010000"));
  const card = (id: string) => screen.getByText(id).closest("article") as HTMLElement;
  expect(within(card("synced__m__r1__20261119-010000")).getByTitle(/^Ran on Renderbox/).textContent).toBe("Renderbox");
  expect(within(card("made-here__m__r1__20261118-010000")).getByTitle(/^Ran on Local/).textContent).toBe("Local");

  // The RUNNER filter applies to every block and says what it shows.
  fireEvent.click(within(bar).getByRole("button", { name: /^Local/ }));
  await waitFor(() => expect(document.body.textContent).not.toContain("made-on-hub__m__r1__20261120-010000"));
  expect(document.body.textContent).toContain("made-here__m__r1__20261118-010000");
  expect(bar.textContent).toContain("Showing Local on every tab");
  fireEvent.click(screen.getByRole("button", { name: /^QUEUE/ }));
  expect(screen.queryByRole("region", { name: "Renderbox queue" })).toBeNull();
  expect(screen.getByRole("region", { name: "Local queue" })).toBeTruthy();
});


// --- Distributed launch: one selection split across runners ---------------------------------------

it("splits a launch across the chosen runners, one run per runner, and shows the batch as one unit", async () => {
  const calls: string[] = [];
  const queues: Record<string, { pending: unknown[] }> = { hub: { pending: [] }, loc: { pending: [] } };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({
        runners: [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766" }],
        active_id: "hub",
      });
    }
    if (url.startsWith("/api/dev/runner-content-sync")) {
      if (method === "POST") calls.push(`sync@${/bench_runner=(\w+)/.exec(url)?.[1]}`);
      return jsonResponse({ synced: true, hash: "h", files: 3, runner: "x" });
    }
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    const runner = /bench_runner=(\w+)/.exec(query)?.[1] ?? "hub";
    if (key === "api/health") return jsonResponse({ openrouter_key_configured: true, anthropic_key_configured: false });
    if (key === "api/batch" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      calls.push(`batch@${runner}:${body.tasks.join(",")}`);
      const jobs = body.tasks.map((task: string, i: number) => ({ id: `${runner}${i}`, task, contestant: body.contestants[0], mode: "full", status: "pending", run_id: null, error: null, enqueued_iso: new Date().toISOString() }));
      queues[runner].pending.push(...jobs);
      return jsonResponse({ enqueued: jobs.length, jobs, skipped: [] });
    }
    if (key === "api/queue") {
      const pending = queues[runner].pending;
      return jsonResponse({ running: null, pending, done: [], paused: null, counts: { pending: pending.length, done: 0, running: 0, total: pending.length } });
    }
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  const picker = await screen.findByRole("group", { name: "Run on" });
  expect(within(picker).getByRole("button", { name: "Renderbox" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(within(picker).getByRole("button", { name: "Local" }));
  const launch = await screen.findByRole("button", { name: /QUEUE 2 RUNS ACROSS RENDERBOX \+ LOCAL/ });
  fireEvent.click(launch);

  await waitFor(() => expect(calls.filter((c) => c.startsWith("batch@"))).toHaveLength(2));
  expect(calls).toEqual(expect.arrayContaining(["sync@hub", "sync@loc"]));
  // Each runner got one of the two pairs; none got both.
  const batches = calls.filter((c) => c.startsWith("batch@")).map((c) => c.split(":")[1]).sort();
  expect(batches).toEqual(["task-a", "task-b"]);
  const batch = await screen.findByRole("region", { name: "Distributed batch" });
  expect(batch.textContent).toContain("2 runs across Renderbox + Local");
  await waitFor(() => expect(batch.textContent).toContain("2 waiting"));
  expect(screen.getByRole("group", { name: "Runner filter" }).textContent).toContain("Batch 0/2 done");
});


// --- Redistribute from QUEUES, and non-eval jobs shown properly ------------------------------------

function twoRunnerQueueFetch(state: { hub: { running: unknown; pending: Record<string, unknown>[] }; loc: { running: unknown; pending: Record<string, unknown>[] } }, calls: string[]) {
  let n = 0;
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({
        runners: [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }, { id: "loc", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766" }],
        active_id: "hub",
      });
    }
    if (url.startsWith("/api/dev/runner-content-sync")) {
      if (method === "POST") calls.push(`sync@${/bench_runner=(\w+)/.exec(url)?.[1]}`);
      return jsonResponse({ synced: false, hash: "h", files: 0, runner: "x" });
    }
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    const runner = (/bench_runner=(\w+)/.exec(query)?.[1] ?? "hub") as "hub" | "loc";
    if (key === "api/health") return jsonResponse({ openrouter_key_configured: true });
    if (key === "api/runs" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      calls.push(`enqueue@${runner}:${body.task}`);
      const job = { id: `new${++n}`, task: body.task, contestant: body.contestant, mode: body.mode, status: "pending", run_id: null, error: null, enqueued_iso: new Date().toISOString() };
      state[runner].pending.push(job);
      return jsonResponse(job);
    }
    if (key.startsWith("api/queue/pending/") && method === "DELETE") {
      const id = decodeURIComponent(key.slice("api/queue/pending/".length));
      calls.push(`remove@${runner}:${id}`);
      state[runner].pending = state[runner].pending.filter((job) => job.id !== id);
      return jsonResponse({ removed: { id } });
    }
    if (key === "api/queue") {
      const q = state[runner];
      return jsonResponse({ running: q.running, pending: q.pending, done: [], paused: null, counts: { pending: q.pending.length, done: 0, running: q.running ? 1 : 0, total: q.pending.length } });
    }
    return jsonResponse(matrixResponses[key]);
  });
}

it("shows a splat job's run, settings, stage and progress, and says splats and evals take turns", async () => {
  const state = {
    hub: { running: {
      id: "j619", task: "", contestant: "", mode: "full", status: "running", type: "splat-bench", lane: "blender", class: "maintenance",
      run_id: "night-market__claude-opus-5.5-think-high__r1__20261116-111732", error: null, enqueued_iso: "", started_iso: new Date(Date.now() - 600_000).toISOString(),
      params: { variant: "cov-v400-s40k-r768-spp16", views: 400, steps: 40000, resolution: 768, samples: 16 },
      progress: { kind: "splat-bench", stage: "views", stages: [{ name: "probes", state: "done" }, { name: "views", state: "running" }, { name: "train", state: "pending" }], views: { done: 212, total: 400 }, pct: 0.3 },
    }, pending: [] },
    loc: { running: null, pending: [] },
  };
  vi.stubGlobal("fetch", twoRunnerQueueFetch(state, []));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByRole("button", { name: /^QUEUE \(/ }));
  const hub = await screen.findByRole("region", { name: "Renderbox queue" });
  await waitFor(() => expect(hub.textContent).toContain("SPLAT BENCH"));
  expect(hub.textContent).toContain("night-market · claude-opus-5.5-think-high");
  expect(hub.textContent).toContain("400 views × 40k steps · 768 px · 16 spp");
  expect(hub.textContent).toContain("Stage: views · 212 / 400 views rendered");
  expect(hub.textContent).toMatch(/a queued eval stops it/);
  expect(within(hub).getByRole("meter", { name: "SPLAT BENCH progress" }).getAttribute("aria-valuenow")).toBe("30");
  expect(screen.getByText(/never run together on one runner/)).toBeTruthy();
});

it("spreads a runner's normally queued evals over another runner: queued there first, then removed here", async () => {
  const calls: string[] = [];
  const p = (id: string, task: string) => ({ id, task, contestant: "model-a", mode: "full", status: "pending", run_id: null, error: null, enqueued_iso: "" });
  const state = { hub: { running: null, pending: [] as Record<string, unknown>[] }, loc: { running: null, pending: [p("l1", "task-a"), p("l2", "task-b"), p("l3", "task-c"), p("l4", "task-d")] } };
  vi.stubGlobal("fetch", twoRunnerQueueFetch(state, calls));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByRole("button", { name: /^QUEUE \(/ }));
  const local = await screen.findByRole("region", { name: "Local queue" });
  await waitFor(() => expect(within(local).getByRole("button", { name: "SPREAD PENDING…" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(within(local).getByRole("button", { name: "SPREAD PENDING…" }));
  const panel = await screen.findByRole("region", { name: "Spread Local pending" });
  const confirm = await within(panel).findByRole("button", { name: "MOVE 2 RUNS" });
  expect(panel.textContent).toContain("→ Renderbox");
  fireEvent.click(confirm);
  await waitFor(() => expect(calls.filter((c) => c.startsWith("remove@"))).toHaveLength(2));
  const order = calls.filter((c) => !c.startsWith("sync@"));
  // Every removal on Local comes after its copy was queued on Renderbox.
  expect(order.filter((c) => c.startsWith("enqueue@hub"))).toHaveLength(2);
  for (const removal of order.filter((c) => c.startsWith("remove@loc"))) {
    const task = state.hub.pending.find((job) => order.indexOf(`enqueue@hub:${job.task}`) < order.indexOf(removal));
    expect(task).toBeTruthy();
  }
  expect(calls[0]).toBe("sync@hub");
  await waitFor(() => expect(screen.getByText(/Spread Local: 2 of 2 moved/)).toBeTruthy());
});

it("moves one waiting eval with MOVE TO, and never offers it for a chained job", async () => {
  const calls: string[] = [];
  const p = (id: string, task: string, extra: Record<string, unknown> = {}) => ({ id, task, contestant: "model-a", mode: "full", status: "pending", run_id: null, error: null, enqueued_iso: "", ...extra });
  const state = { hub: { running: null, pending: [] as Record<string, unknown>[] }, loc: { running: null, pending: [p("l1", "task-a"), p("l2", "task-b", { after_job: "l1" })] } };
  vi.stubGlobal("fetch", twoRunnerQueueFetch(state, calls));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByRole("button", { name: /^QUEUE \(/ }));
  const local = await screen.findByRole("region", { name: "Local queue" });
  await within(local).findByText("task-b");
  // l1 is the upstream of l2 and l2 is chained: neither may move.
  expect(within(local).queryByRole("button", { name: /^MOVE task-/ })).toBeNull();
  state.loc.pending = [p("l3", "task-c")];
  fireEvent.click(screen.getByRole("button", { name: "REFRESH" }));
  fireEvent.click(await within(local).findByRole("button", { name: "MOVE task-c · model-a TO Renderbox" }));
  await waitFor(() => expect(calls).toEqual(["sync@hub", "enqueue@hub:task-c", "remove@loc:l3"]));
});


// --- Lighter reads: RESULTS from the fleet view's listings, trimmed finished-jobs lists ------------

it("builds RESULTS from the fleet view's listings and reads queues trimmed until SHOW ALL", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const finished = Array.from({ length: 8 }, (_, i) => ({
    id: "d" + i, task: "task-a", contestant: "model-a", mode: "full", rep: 1, status: "ok", run_id: "finished-run-" + i, error: null, enqueued_iso: "",
  }));
  const queueReads: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/dev/runner-connection")) {
      return jsonResponse({ runners: [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }], active_id: "hub" });
    }
    if (url.startsWith("/api/dev/runs-unified")) {
      expect(url).toContain("listings=1");
      return jsonResponse({ runs: [], runnerStatus: [{ name: "Renderbox (hub)", reachable: true }], listings: [
        { id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x", reachable: true, runs: [{ ...base, run_id: "via-fleet-view__m__r1__20261121-010000" }] },
      ] });
    }
    const raw = url.split("/api/dev/runner/")[1] ?? "";
    const key = bareKey(raw).split("?")[0];
    if (key === "api/queue") {
      queueReads.push(raw);
      const limit = /[?&]done=(\d+)/.exec(raw)?.[1];
      const done = limit === undefined ? finished : finished.slice(finished.length - Number(limit));
      return jsonResponse({ running: null, pending: [], done, paused: null, counts: { pending: 0, done: finished.length, running: 0, total: finished.length } });
    }
    if (key === "api/runs") throw new Error("RESULTS must not list each runner again");
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);

  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  await waitFor(() => expect(document.body.textContent).toContain("via-fleet-view__m__r1__20261121-010000"));

  fireEvent.click(screen.getByRole("button", { name: /^QUEUE/ }));
  const hub = await screen.findByRole("region", { name: "Renderbox queue" });
  await waitFor(() => expect(hub.textContent).toContain("finished-run-7"));
  expect(queueReads.every((path) => path.includes("done=5"))).toBe(true);
  expect(hub.textContent).not.toContain("finished-run-0");

  fireEvent.click(within(hub).getByRole("button", { name: "SHOW ALL 8 RECENT" }));
  await waitFor(() => expect(hub.textContent).toContain("finished-run-0"));
  expect(queueReads.some((path) => !path.includes("done="))).toBe(true);
});


// --- MAKE SPLAT(S) on RESULTS ----------------------------------------------------------------------

it("MAKE SPLAT: cards say each run's splat state, one click queues on the run's home runner, bulk asks first", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const mk = (id: string) => ({ ...base, run_id: id, status: "ok" });
  const runs = [mk("open-a"), mk("open-b"), mk("glbtask"), mk("nofile"), mk("ready"), mk("busy")];
  const stages = (lod: boolean) => ({ views: lod, trained: lod, lod, published: false });
  const row = (id: string, over: Record<string, unknown> = {}) => ({ id, task: "t", slug: "m", stages: stages(false), reached: null, hasScene: true, hasBlend: true, lodBytes: null, deliverable: "scene", ...over });
  const feed = {
    runs: [row("open-a"), row("open-b"), row("glbtask", { deliverable: "glb" }), row("nofile", { deliverable: null }), row("ready", { stages: stages(true) }),
      row("busy", { job: { id: "s9", state: "running", runner: "Renderbox", runnerId: "hub", progress: { stage: "training", chips: [], fraction: 0.5, barText: "step 20k / 40k", overall: 0.6, detail: "", stale: false, previewStamp: null, previewLabel: "" } } })],
    runners: [{ id: "hub", name: "Renderbox", reachable: true, splat_capable: true }],
  };
  const posts: Array<{ runner: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/splat-release")) return jsonResponse(feed);
    if (url.startsWith("/api/dev/runner-connection")) return jsonResponse({ runners: [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }], active_id: "hub" });
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    if (key === "api/jobs" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push({ runner: /bench_runner=(\w+)/.exec(query)?.[1] ?? "", body });
      return jsonResponse({ jobs: body.subject.runs.map((id: string) => ({ id: `j-${id}` })), deduped: false });
    }
    return jsonResponse(key === "api/runs" ? runs : matrixResponses[key]);
  }));
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  const card = (id: string) => screen.getByText(id).closest("article") as HTMLElement;
  await waitFor(() => expect(within(card("ready")).getByTestId("splat-state").textContent).toContain("SPLAT READY"));
  expect(within(card("nofile")).getByTestId("splat-state").textContent).toContain("task file not found");
  expect(within(card("nofile")).queryByRole("button", { name: "MAKE SPLAT" })).toBeNull();
  // A glb task gets a splat too (outputs.outputs_for): its card offers MAKE SPLAT like a scene task's.
  expect(within(card("glbtask")).getByRole("button", { name: "MAKE SPLAT" })).toBeTruthy();
  expect(within(card("busy")).getByTestId("splat-state").textContent).toContain("SPLAT RUNNING");
  expect(within(card("busy")).getByRole("meter", { name: "Splat job progress" }).getAttribute("aria-valuenow")).toBe("60");

  fireEvent.click(within(card("open-a")).getByRole("button", { name: "MAKE SPLAT" }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(confirm).not.toHaveBeenCalled();
  expect(posts[0]).toMatchObject({ runner: "hub", body: { type: "splat", subject: { runs: ["open-a"] }, origin: "eval-lab" } });
  expect(String(posts[0].body.idempotency_key)).toMatch(/^eval-lab-splat:/);

  // Nothing selected: the bulk action offers every eligible run in the list, and asks first.
  fireEvent.click(await screen.findByRole("button", { name: "MAKE SPLATS (3)" }));
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(String((confirm.mock.calls[0] as unknown[])[0])).toMatch(/Make splats for 3 runs\?[\s\S]*Renderbox: 3 runs[\s\S]*GPU-heavy/);
  expect((posts[1].body.subject as { runs: string[] }).runs.sort()).toEqual(["glbtask", "open-a", "open-b"]);
  expect(await screen.findByText(/Splat — Renderbox: queued 3/)).toBeTruthy();
});

it("results show a splat badge and task outputs per card, a splat summary, and a NO SPLAT view", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const mk = (id: string, task: string) => ({ ...base, run_id: id, task, status: "ok" });
  const runs = [mk("have", "sc"), mk("lack", "sc"), mk("glbrun", "gl"), mk("busy", "sc")];
  const stages = (lod: boolean) => ({ views: lod, trained: lod, lod, published: false });
  const row = (id: string, task: string, over: Record<string, unknown> = {}) => ({ id, task, slug: "m", stages: stages(false), reached: null, hasScene: true, hasBlend: true, lodBytes: null, deliverable: task === "gl" ? "glb" : "scene", ...over });
  const feed = {
    runs: [row("have", "sc", { stages: stages(true) }), row("lack", "sc"), row("glbrun", "gl"), row("busy", "sc", { job: { id: "s1", state: "pending", runner: "Renderbox", runnerId: "hub" } })],
    runners: [{ id: "hub", name: "Renderbox", reachable: true, splat_capable: true }],
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/dev/splat-release")) return jsonResponse(feed);
    if (url.startsWith("/api/dev/runner-connection")) return jsonResponse({ runners: [{ id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }], active_id: "hub" });
    const [key] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    return jsonResponse(key === "api/runs" ? runs : matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  const card = (id: string) => screen.getByText(id).closest("article") as HTMLElement;
  await waitFor(() => expect(within(card("have")).getByTestId("splat-badge").textContent).toBe("SPLAT"));
  expect(within(card("lack")).getByTestId("splat-badge").textContent).toBe("NO SPLAT");
  expect(within(card("busy")).getByTestId("splat-badge").textContent).toBe("SPLAT QUEUED");
  expect(within(card("lack")).getByTestId("task-outputs").textContent).toContain("OUTPUTS: SPLAT");
  expect(within(card("lack")).getByTestId("task-outputs").textContent).toContain("3D scene");
  expect(within(card("glbrun")).getByTestId("task-outputs").textContent).toContain("SPLAT · GLB");
  expect(within(card("glbrun")).getByTestId("task-outputs").textContent).toContain("3D asset (GLB) + splat");
  expect(screen.getByTestId("splat-summary").textContent).toContain("1 ready · 2 missing · 1 queued/running");
  expect(screen.getByTestId("splat-summary").textContent).toContain("1 scene (splat) · 1 glb (splat + GLB)");
  fireEvent.click(screen.getByRole("button", { name: "NO SPLAT (2)" }));
  expect(screen.queryByText("have")).toBeNull();
  expect(screen.queryByText("busy")).toBeNull();
  expect(screen.getByText("lack")).toBeTruthy();
  expect(screen.getByText("glbrun")).toBeTruthy();
  // SELECT ALL acts on the runs shown in this view, not every run.
  fireEvent.click(screen.getByRole("button", { name: "SELECT ALL" }));
  expect(screen.getByRole("button", { name: "DELETE SELECTED (2)" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "CLEAR SELECTION" }));
  // MAKE SPLATS with nothing selected still counts the eligible runs of the shown list.
  expect(screen.getByRole("button", { name: "MAKE SPLATS (2)" })).toBeTruthy();
});

it("MAKE SPLAT sends a run held by this PC to the runner chosen under SPLAT ON, and can keep it local", async () => {
  window.localStorage.clear();
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const runs = [{ ...base, run_id: "mine", status: "ok" }];
  const feed = {
    runs: [{ id: "mine", task: "t", slug: "m", stages: { views: false, trained: false, lod: false, published: false }, reached: null, hasScene: true, hasBlend: true, lodBytes: null, deliverable: "scene" }],
    runners: [{ id: "hub", name: "Renderbox", reachable: true, splat_capable: true }],
  };
  const sent: Array<{ body: unknown; headers: unknown }> = [];
  const jobs: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/splat-release")) return jsonResponse(feed);
    if (url.startsWith("/api/dev/splat-process")) { sent.push({ body: JSON.parse(String(init?.body)), headers: init?.headers }); return jsonResponse({ accepted: ["mine"], already: [], rejected: [] }); }
    if (url.startsWith("/api/dev/runner-connection")) return jsonResponse({ runners: [{ id: "loc", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766" }, { id: "hub", name: "Renderbox (hub)", url: "https://hub.example/hub/r/x" }], active_id: "loc" });
    const [key, query = ""] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    if (key === "api/jobs" && init?.method === "POST") { jobs.push(/bench_runner=(\w+)/.exec(query)?.[1] ?? ""); return jsonResponse({ jobs: [{ id: "j" }], deduped: false }); }
    // Only this PC's console holds the run.
    if (key === "api/runs") return jsonResponse(/bench_runner=hub/.test(query) ? [] : runs);
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  const group = await screen.findByRole("group", { name: "SPLAT THIS PC'S RUNS ON" });
  expect(within(group).getByRole("button", { name: "Renderbox" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(await screen.findByRole("button", { name: "MAKE SPLAT" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0].body).toEqual({ runner_id: "hub", run_ids: ["mine"] });
  expect(sent[0].headers).toMatchObject({ "x-bench-dev": "1" });
  expect(jobs).toEqual([]);
  expect(await screen.findByText(/Splat — Renderbox: sending 1 run from this PC/)).toBeTruthy();

  fireEvent.click(within(group).getByRole("button", { name: "This PC" }));
  fireEvent.click(await screen.findByRole("button", { name: "MAKE SPLAT" }));
  await waitFor(() => expect(jobs).toEqual(["loc"]));
  expect(sent).toHaveLength(1);
  window.localStorage.clear();
});

it("MAKE SPLATS with a selection queues only its eligible runs, and a declined confirm queues nothing", async () => {
  const base = (matrixResponses["api/runs"] as Array<{ run_id: string; [key: string]: unknown }>)[0];
  const runs = [{ ...base, run_id: "a", status: "ok" }, { ...base, run_id: "b", status: "ok" }];
  const feed = { runs: ["a", "b"].map((id) => ({ id, task: "t", slug: "m", stages: { views: false, trained: false, lod: id === "b", published: false }, reached: null, hasScene: true, hasBlend: true, lodBytes: null, deliverable: "scene" })), runners: [] };
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/dev/splat-release")) return jsonResponse(feed);
    const key = bareKey(url.split("/api/dev/runner/")[1]);
    if (key === "api/jobs" && init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return jsonResponse({ jobs: [{ id: "j" }], deduped: false }); }
    return jsonResponse(key === "api/runs" ? runs : matrixResponses[key]);
  }));
  vi.stubGlobal("confirm", vi.fn(() => false));
  render(<EvalWorkspace />);
  fireEvent.click(await screen.findByRole("button", { name: "RESULTS" }));
  fireEvent.click(await screen.findByLabelText("Select run b"));
  await waitFor(() => expect(screen.getByRole("button", { name: "MAKE SPLATS (0 SELECTED)" }).hasAttribute("disabled")).toBe(true));
  fireEvent.click(screen.getByLabelText("Select run a"));
  fireEvent.click(screen.getByRole("button", { name: "MAKE SPLATS (1 SELECTED)" }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(posts).toEqual([]);
});


// --- Monthly allowance: a key at or over its allowance starts no NEW paid run --------------------------------

const fleetCalls: string[] = []; // bodies of POST api/spend/fleet, kept apart from `calls` (queueing)

function allowanceFetch(opts: { spent: number; allowance: number | null; extra?: { archived?: unknown[]; deleted?: unknown[] } | 404 }, calls: string[]) {
  const route = (slug: string) => (slug === "model-b" ? "openai" : "anthropic");
  const now = new Date().toISOString();
  fleetCalls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/dev/runner-connection")) return jsonResponse({ runners: [{ id: "loc", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766" }], active_id: "loc" });
    if (url.startsWith("/api/dev/runner-content-sync")) { if (method === "POST") calls.push("sync"); return jsonResponse({ synced: false, hash: "h", files: 0, runner: "x" }); }
    const [key] = (bareKey(url.split("/api/dev/runner/")[1]) ?? "").split("?");
    if (key === "api/contestants") return jsonResponse((matrixResponses["api/contestants"] as { slug: string }[]).map((c) => ({ ...c, provider_route: route(c.slug) })));
    if (key === "api/runs") return jsonResponse([{ run_id: `task-b__model-b__r1__${now.slice(0, 10).replace(/-/g, "")}-000000`, task: "task-b", slug: "model-b", model: "lab/model-b", status: "ok", done_declared: true, tool_calls: 1, cost_usd: opts.spent, provider_route: "openai", provider_key: null, started_at: now, mode: "full", rep: 1, has_hero: false, published: false }]);
    if (key === "api/settings/keys") return jsonResponse({ routes: { openai: { active: "default", slots: [{ id: "default", name: "OpenAI", allowance_usd: opts.allowance, persisted: true, active: true }] } } });
    if (key === "api/spend/fleet" && method === "POST") { fleetCalls.push(String(init?.body)); return jsonResponse({ stored: 1, month: "x" }); }
    if (key === "api/spend/extra") return opts.extra && opts.extra !== 404 ? jsonResponse(opts.extra) : new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    if (key === "api/batch" && method === "POST") { calls.push(`batch:${JSON.parse(String(init?.body)).contestants.join(",")}`); return jsonResponse({ enqueued: 1, jobs: [], skipped: [] }); }
    return jsonResponse(matrixResponses[key]);
  }));
}

it("blocks launching when every selected model's key is over its monthly allowance, naming the key and where to change it", async () => {
  const calls: string[] = [];
  allowanceFetch({ spent: 95, allowance: 90 }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  const alert = await screen.findByTestId("spend-block");
  expect(alert.textContent).toContain("NEW RUNS BLOCKED");
  expect(alert.textContent).toContain("OpenAI key 'OpenAI' is over its $90 monthly allowance ($95.00 recorded this month)");
  expect(alert.textContent).toContain("Running jobs are not stopped");
  const blockedButton = screen.getByRole("button", { name: "BLOCKED · MONTHLY ALLOWANCE REACHED" }) as HTMLButtonElement;
  expect(blockedButton.disabled).toBe(true);
  expect(blockedButton.title).toContain("over its $90 monthly allowance");
  const opened = vi.fn();
  window.addEventListener("bench:open-runner-connection", opened);
  fireEvent.click(within(alert).getByRole("button", { name: /CHANGE ALLOWANCE/ }));
  expect(opened).toHaveBeenCalledTimes(1);
  expect(calls).toEqual([]);
});

it("launches only the allowed models after a confirm that lists the blocked ones", async () => {
  const calls: string[] = [];
  allowanceFetch({ spent: 95, allowance: 90 }, calls);
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-a"));
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  const alert = await screen.findByTestId("spend-block");
  expect(alert.textContent).toMatch(/2 OF 3 RUNS BLOCKED/);
  fireEvent.click(screen.getByRole("button", { name: /^QUEUE 3 RUNS/ }));
  await waitFor(() => expect(calls).toContain("batch:model-a"));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(String((confirm.mock.calls[0] as unknown[])[0])).toContain("model-b");
  expect(calls.filter((c) => c.startsWith("batch:"))).toEqual(["batch:model-a"]);
});

it("counts deleted and archived runs: they block the launch and show as their own line in the panel", async () => {
  const calls: string[] = [];
  const stamp = new Date().toISOString();
  const row = (run_id: string, cost: number) => ({ run_id, started_at: stamp, cost_usd: cost, provider_route: "openai", provider_key: null });
  // 50 listed + 30 deleted + 15 archived = 95 against a $90 allowance; the same deleted run on two runners counts once.
  allowanceFetch({ spent: 50, allowance: 90, extra: { deleted: [row("gone__m__r1__20261201-000000", 30)], archived: [row("arch__m__r1__20261201-000000", 15)] } }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  const alert = await screen.findByTestId("spend-block");
  expect(alert.textContent).toContain("over its $90 monthly allowance ($95.00 recorded this month)");
  fireEvent.click(screen.getByRole("button", { name: "RESULTS" }));
  const line = await screen.findByTestId("spend-extra");
  expect(line.textContent).toContain("deleted runs $30.00 this month");
  expect(line.textContent).toContain("archived runs $15.00 this month");
});

it("a runner without the spend endpoint (404) adds nothing and gates on its listed runs", async () => {
  const calls: string[] = [];
  allowanceFetch({ spent: 50, allowance: 90, extra: 404 }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  await screen.findByRole("button", { name: /^QUEUE 2 RUNS/ });
  fireEvent.click(screen.getByRole("button", { name: "RESULTS" }));
  await screen.findByLabelText("Spend per provider");
  expect(screen.queryByTestId("spend-extra")).toBeNull();
  expect(screen.queryByTestId("spend-block")).toBeNull();
});

it("tells every console the fleet's month spend per key, on load and again before a launch", async () => {
  const calls: string[] = [];
  allowanceFetch({ spent: 50, allowance: 90 }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  const pushes = () => fleetCalls.map((c) => JSON.parse(c) as { month: string; totals: { route: string; key: string; usd: number }[] });
  await waitFor(() => expect(pushes().length).toBeGreaterThan(0));
  expect(pushes().at(-1)!.totals).toEqual([{ route: "openai", key: "default", usd: 50 }]);
  const before = pushes().length;
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  fireEvent.click(await screen.findByRole("button", { name: /^QUEUE 2 RUNS/ }));
  await waitFor(() => expect(calls.some((c) => c.startsWith("batch:"))).toBe(true));
  expect(pushes().length).toBeGreaterThan(before);
});

it("shows the default key's route budget as a guide only: it blocks nothing", async () => {
  const calls: string[] = [];
  allowanceFetch({ spent: 150, allowance: null }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  await screen.findByRole("button", { name: /^QUEUE 2 RUNS/ });
  fireEvent.click(screen.getByRole("button", { name: "RESULTS" }));
  expect((await screen.findAllByText(/guide only, not enforced/)).length).toBeGreaterThan(0);
  expect(document.querySelector('[data-blocked="true"]')).toBeNull();
  expect(screen.queryByTestId("spend-block")).toBeNull();
  expect(document.body.textContent).toContain("at most the run in flight on each runner");
});

it("does not gate a key under its allowance, and says nothing for a key with no limit", async () => {
  const calls: string[] = [];
  allowanceFetch({ spent: 50, allowance: 90 }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByLabelText("Toggle model model-b"));
  await screen.findByRole("button", { name: /^QUEUE 2 RUNS/ });
  await waitFor(() => expect(calls).toEqual([]));
  expect(screen.queryByTestId("spend-block")).toBeNull();
  expect((screen.getByRole("button", { name: /^QUEUE 2 RUNS/ }) as HTMLButtonElement).disabled).toBe(false);
});

it("shows the spend bar at its limit as NEW RUNS BLOCKED, and an allowance of 0 as a kill switch", async () => {
  const calls: string[] = [];
  allowanceFetch({ spent: 90, allowance: 90 }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByRole("button", { name: "RESULTS" }));
  await waitFor(() => expect(document.querySelector('[data-blocked="true"]')).not.toBeNull());
  const bar = document.querySelector('[data-blocked="true"]') as HTMLElement;
  expect(bar.textContent).toContain("NEW RUNS BLOCKED");
  expect(bar.textContent).toContain("$0.00 left");
  cleanup();
  allowanceFetch({ spent: 0, allowance: 0 }, calls);
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(screen.getByRole("button", { name: "RESULTS" }));
  await waitFor(() => expect(document.querySelector('[data-blocked="true"]')?.textContent).toContain("ALL PAID RUNS BLOCKED (allowance 0)"));
});

it("shows why a pending eval is held in the queue, when its key is over the allowance", async () => {
  const reason = "OpenAI key 'OpenAI' is over its $90 monthly allowance ($95.40 recorded this month); it starts by itself when the month rolls over or the allowance is raised or cleared";
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const key = bareKey(String(input).split("/api/dev/runner/")[1]);
    if (key === "api/queue") return jsonResponse({ running: null, pending: [{ id: "j1", task: "task-a", contestant: "model-b", mode: "full", rep: 1, status: "pending", run_id: null, error: null, enqueued_iso: "", blocked_reason: reason }], done: [], paused: null, counts: { pending: 1, done: 0, running: 0, total: 1 } });
    return jsonResponse(matrixResponses[key]);
  }));
  render(<EvalWorkspace />);
  await screen.findByText("Task A");
  fireEvent.click(await screen.findByRole("button", { name: /^QUEUE \(1\)/ }));
  const held = await screen.findByTestId("job-blocked");
  expect(held.textContent).toContain("Waiting:");
  expect(held.textContent).toContain("over its $90 monthly allowance");
});
