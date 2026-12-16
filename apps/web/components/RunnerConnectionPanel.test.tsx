// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RunnerConnectionPanel, { CapabilitiesSummary } from "./RunnerConnectionPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("loads, saves, and health-checks a remote runner without exposing its saved token", async () => {
  const onConnected = vi.fn();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/dev/runner-connection") && init?.method === "POST") {
      return Response.json({ url: "http://runner-pc:8765", source: "saved", token_configured: true, editable: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/openrouter") && init?.method === "POST") {
      return Response.json({ configured: true, persisted: true });
    }
    if (url.includes("/api/dev/runner-connection")) {
      return Response.json({ url: "http://old-runner:8765", source: "saved", token_configured: true, editable: true });
    }
    if (url.endsWith("/api/dev/runner/api/health")) {
      return Response.json({
        service: "blender-bench-runner", status: "ok", hostname: "RUNNER-PC",
        auth_required: true, openrouter_key_configured: true,
        openrouter_key_persisted: true,
        blender: { configured: true, exists: true, path: "C:/Blender/blender.exe" },
        mcp: {
          ready: true, lifecycle: "per-eval", port: 9876,
          distribution: "Blender Lab", release: "1.0.0",
          bridge: { present: true, command: "blender-mcp.exe", version: "1.0.0" },
          addon: { present: true, version: "1.0.0" },
          bootstrap: { present: true },
        },
        queue: { running: 0, pending: 0, paused: false },
      });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<RunnerConnectionPanel onConnected={onConnected} />);
  expect(await screen.findByRole("button", { name: /RUNNER ONLINE/i })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /RUNNER ONLINE/i }));

  const urlInput = screen.getByLabelText("RUNNER URL") as HTMLInputElement;
  const tokenInput = screen.getByLabelText("PAIRING TOKEN") as HTMLInputElement;
  expect(urlInput.value).toBe("http://old-runner:8765");
  expect(tokenInput.value).toBe("");
  expect(tokenInput.placeholder).toMatch(/saved/i);

  fireEvent.change(urlInput, { target: { value: "http://runner-pc:8765" } });
  fireEvent.change(tokenInput, { target: { value: "new-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "SAVE & TEST" }));

  await waitFor(() => expect(onConnected).toHaveBeenCalledOnce());
  const saveCall = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(String(saveCall?.[1]?.body))).toEqual({
    url: "http://runner-pc:8765", token: "new-secret", clear_token: false,
  });
  expect(screen.getByText(/RUNNER-PC/)).toBeTruthy();
  expect(document.body.textContent).not.toContain("new-secret");

  const keyInput = screen.getByLabelText("OPENROUTER API KEY") as HTMLInputElement;
  fireEvent.change(keyInput, { target: { value: "fake-openrouter-browser-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "SAVE OPENROUTER KEY" }));

  await waitFor(() => {
    const keyCall = fetchMock.mock.calls.find(([input, init]) =>
      String(input).endsWith("/api/dev/runner/api/settings/openrouter")
      && init?.method === "POST");
    expect(JSON.parse(String(keyCall?.[1]?.body))).toEqual({
      api_key: "fake-openrouter-browser-secret",
    });
  });
  expect(keyInput.value).toBe("");
  expect(document.body.textContent).not.toContain("fake-openrouter-browser-secret");
  expect(screen.getByText(/BLENDER MCP/).textContent).toMatch(/READY/);
  expect(screen.getByText(/BLENDER MCP/).textContent).toMatch(/OFFICIAL 1.0.0/);
});

it("shows an actionable unauthorized health state", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes("/api/dev/runner-connection")) {
      return Response.json({ url: "http://runner:8765", source: "saved", token_configured: false, editable: true });
    }
    return Response.json({ error: "runner authentication required" }, { status: 401 });
  }));

  render(<RunnerConnectionPanel onConnected={() => undefined} />);

  expect(await screen.findByRole("button", { name: /RUNNER UNAUTHORIZED/i })).toBeTruthy();
  expect(screen.getAllByText(/pairing token/i).length).toBeGreaterThan(0);
});

it("keeps an environment-seeded connection editable while configuring the remote key", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/dev/runner-connection")) {
      return Response.json({
        url: "http://runner:8765", source: "environment",
        token_configured: true, editable: true,
      });
    }
    if (url.endsWith("/api/dev/runner/api/settings/openrouter") && init?.method === "POST") {
      return Response.json({ configured: true, persisted: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/openrouter") && init?.method === "DELETE") {
      return Response.json({ configured: false, persisted: false });
    }
    return Response.json({
      service: "blender-bench-runner", status: "degraded", hostname: "RUNNER",
      auth_required: true, openrouter_key_configured: false,
      openrouter_key_persisted: false,
      blender: { configured: true, exists: true, path: "C:/Blender/blender.exe" },
      mcp: {
        ready: true, lifecycle: "per-eval", port: 9876,
        distribution: "Blender Lab", release: "1.0.0",
        bridge: { present: true, command: "blender-mcp.exe", version: "1.0.0" },
        addon: { present: true, version: "1.0.0" },
        bootstrap: { present: true },
      },
      queue: { running: 0, pending: 0, paused: false },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  expect(await screen.findByRole("button", { name: /RUNNER DEGRADED/i })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /RUNNER DEGRADED/i }));

  // Regression: an env-seeded connection used to disable this field, stranding
  // the LAN Eval Lab on the local console with no way to reach the real runner.
  expect((screen.getByLabelText("RUNNER URL") as HTMLInputElement).disabled).toBe(false);
  const keyInput = screen.getByLabelText("OPENROUTER API KEY") as HTMLInputElement;
  expect(keyInput.disabled).toBe(false);
  fireEvent.change(keyInput, { target: { value: "fake-openrouter-new-key" } });
  fireEvent.click(screen.getByRole("button", { name: "SAVE OPENROUTER KEY" }));

  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/dev/runner/api/settings/openrouter",
    expect.objectContaining({ method: "POST" }),
  ));
});

/** The health-metadata span, not the key form label that shares its prefix. */
function routeMeta(label: string): HTMLElement {
  return screen.getByText((_, element) =>
    element?.tagName === "SPAN" && new RegExp(`^${label} (READY|MISSING)$`).test(element.textContent ?? ""));
}

function anthropicMeta(): HTMLElement {
  return routeMeta("ANTHROPIC");
}

function keyFlowHealth(keys: { openrouter: boolean; anthropic?: boolean; openai?: boolean; google?: boolean }) {
  return {
    service: "blender-bench-runner",
    status: keys.openrouter || keys.anthropic || keys.openai || keys.google ? "ok" : "degraded",
    hostname: "RUNNER",
    auth_required: true,
    openrouter_key_configured: keys.openrouter,
    openrouter_key_persisted: keys.openrouter,
    ...(keys.anthropic === undefined ? {} : {
      anthropic_key_configured: keys.anthropic,
      anthropic_key_persisted: keys.anthropic,
    }),
    ...(keys.openai === undefined ? {} : {
      openai_key_configured: keys.openai,
      openai_key_persisted: keys.openai,
    }),
    ...(keys.google === undefined ? {} : {
      google_key_configured: keys.google,
      google_key_persisted: keys.google,
    }),
    blender: { configured: true, exists: true, path: "C:/Blender/blender.exe" },
    mcp: {
      ready: true, lifecycle: "per-eval", port: 9876,
      distribution: "Blender Lab", release: "1.0.0",
      bridge: { present: true, command: "blender-mcp.exe", version: "1.0.0" },
      addon: { present: true, version: "1.0.0" },
      bootstrap: { present: true },
    },
    queue: { running: 0, pending: 0, paused: false },
  };
}

it("saves and clears the Anthropic key through its own runner endpoint without exposing it", async () => {
  const keys = { openrouter: false, anthropic: false };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/dev/runner-connection")) {
      return Response.json({ url: "http://runner:8765", source: "saved", token_configured: true, editable: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/anthropic") && init?.method === "POST") {
      keys.anthropic = true;
      return Response.json({ configured: true, persisted: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/anthropic") && init?.method === "DELETE") {
      keys.anthropic = false;
      return Response.json({ configured: false, persisted: false });
    }
    if (url.endsWith("/api/dev/runner/api/health")) return Response.json(keyFlowHealth(keys));
    return Response.json({ error: "not found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: /RUNNER DEGRADED/i }));
  expect(screen.getByText(/setup still needs an OpenRouter, Anthropic, OpenAI or Google key/)).toBeTruthy();

  const keyInput = screen.getByLabelText("ANTHROPIC API KEY") as HTMLInputElement;
  expect(keyInput.type).toBe("password");
  expect(keyInput.placeholder).toBe("sk-ant-…");
  fireEvent.change(keyInput, { target: { value: "fake-anthropic-browser-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "SAVE ANTHROPIC KEY" }));

  await waitFor(() => {
    const keyCall = fetchMock.mock.calls.find(([input, init]) =>
      String(input).endsWith("/api/dev/runner/api/settings/anthropic")
      && init?.method === "POST");
    expect(JSON.parse(String(keyCall?.[1]?.body))).toEqual({ api_key: "fake-anthropic-browser-secret" });
  });
  expect(await screen.findByRole("button", { name: /RUNNER ONLINE/i })).toBeTruthy();
  expect(keyInput.value).toBe("");
  expect(keyInput.placeholder).toMatch(/saved on runner/i);
  expect(document.body.textContent).not.toContain("fake-anthropic-browser-secret");
  expect(anthropicMeta().textContent).toMatch(/READY/);
  // The OpenRouter route is untouched by an Anthropic save.
  expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/settings/openrouter"))).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "Clear Anthropic key" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/dev/runner/api/settings/anthropic",
    expect.objectContaining({ method: "DELETE" }),
  ));
  await waitFor(() => expect(anthropicMeta().textContent).toMatch(/MISSING/));
});

it("treats a runner that predates Anthropic routing as having no Anthropic key", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes("/api/dev/runner-connection")) {
      return Response.json({ url: "http://runner:8765", source: "saved", token_configured: true, editable: true });
    }
    return Response.json(keyFlowHealth({ openrouter: true }));
  }));

  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: /RUNNER ONLINE/i }));

  expect(anthropicMeta().textContent).toMatch(/MISSING/);
  expect((screen.getByRole("button", { name: "Clear Anthropic key" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Clear OpenRouter key" }) as HTMLButtonElement).disabled).toBe(false);
  // Equally a runner that predates OpenAI routing.
  expect(routeMeta("OPENAI").textContent).toMatch(/MISSING/);
  expect((screen.getByRole("button", { name: "Clear OpenAI key" }) as HTMLButtonElement).disabled).toBe(true);
});

it("saves and clears the OpenAI key through its own runner endpoint without exposing it", async () => {
  const keys = { openrouter: false, anthropic: false, openai: false };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/dev/runner-connection")) {
      return Response.json({ url: "http://runner:8765", source: "saved", token_configured: true, editable: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/openai") && init?.method === "POST") {
      keys.openai = true;
      return Response.json({ configured: true, persisted: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/openai") && init?.method === "DELETE") {
      keys.openai = false;
      return Response.json({ configured: false, persisted: false });
    }
    if (url.endsWith("/api/dev/runner/api/health")) return Response.json(keyFlowHealth(keys));
    return Response.json({ error: "not found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: /RUNNER DEGRADED/i }));

  const keyInput = screen.getByLabelText("OPENAI API KEY") as HTMLInputElement;
  expect(keyInput.type).toBe("password");
  expect(keyInput.placeholder).toBe("sk-proj-…");
  fireEvent.change(keyInput, { target: { value: "fake-openai-browser-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "SAVE OPENAI KEY" }));

  await waitFor(() => {
    const keyCall = fetchMock.mock.calls.find(([input, init]) =>
      String(input).endsWith("/api/dev/runner/api/settings/openai")
      && init?.method === "POST");
    expect(JSON.parse(String(keyCall?.[1]?.body))).toEqual({ api_key: "fake-openai-browser-secret" });
  });
  expect(await screen.findByRole("button", { name: /RUNNER ONLINE/i })).toBeTruthy();
  expect(keyInput.value).toBe("");
  expect(document.body.textContent).not.toContain("fake-openai-browser-secret");
  expect(routeMeta("OPENAI").textContent).toMatch(/READY/);
  expect(anthropicMeta().textContent).toMatch(/MISSING/);
  // No other route's store is touched by an OpenAI save.
  expect(fetchMock.mock.calls.some(([input]) =>
    /\/settings\/(openrouter|anthropic)/.test(String(input)))).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "Clear OpenAI key" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/dev/runner/api/settings/openai",
    expect.objectContaining({ method: "DELETE" }),
  ));
  await waitFor(() => expect(routeMeta("OPENAI").textContent).toMatch(/MISSING/));
});

it("saves and clears the Google (Gemini API) key through its own runner endpoint", async () => {
  const keys = { openrouter: false, anthropic: false, openai: false, google: false };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/dev/runner-connection")) {
      return Response.json({ url: "http://runner:8765", source: "saved", token_configured: true, editable: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/google") && init?.method === "POST") {
      keys.google = true;
      return Response.json({ configured: true, persisted: true });
    }
    if (url.endsWith("/api/dev/runner/api/settings/google") && init?.method === "DELETE") {
      keys.google = false;
      return Response.json({ configured: false, persisted: false });
    }
    if (url.endsWith("/api/dev/runner/api/health")) return Response.json(keyFlowHealth(keys));
    return Response.json({ error: "not found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: /RUNNER DEGRADED/i }));

  const keyInput = screen.getByLabelText("GOOGLE API KEY") as HTMLInputElement;
  expect(keyInput.type).toBe("password");
  expect(keyInput.placeholder).toBe("AIza…");
  fireEvent.change(keyInput, { target: { value: "fake-google-browser-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "SAVE GOOGLE KEY" }));

  await waitFor(() => {
    const keyCall = fetchMock.mock.calls.find(([input, init]) =>
      String(input).endsWith("/api/dev/runner/api/settings/google")
      && init?.method === "POST");
    expect(JSON.parse(String(keyCall?.[1]?.body))).toEqual({ api_key: "fake-google-browser-secret" });
  });
  expect(await screen.findByRole("button", { name: /RUNNER ONLINE/i })).toBeTruthy();
  expect(document.body.textContent).not.toContain("fake-google-browser-secret");
  expect(routeMeta("GOOGLE").textContent).toMatch(/READY/);
  expect(fetchMock.mock.calls.some(([input]) =>
    /\/settings\/(openrouter|anthropic|openai)/.test(String(input)))).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "Clear Google key" }));
  await waitFor(() => expect(routeMeta("GOOGLE").textContent).toMatch(/MISSING/));
});

const REGISTRY = {
  url: "http://127.0.0.1:8766",
  source: "environment",
  token_configured: false,
  editable: true,
  active_id: "env",
  runners: [
    {
      id: "env", name: "127.0.0.1:8766", url: "http://127.0.0.1:8766",
      source: "environment", token_configured: false, active: true,
      health: { reachable: true, status: "degraded", error: null },
    },
    {
      id: "lan-1", name: "Renderbox", url: "http://192.168.50.20:8765",
      source: "saved", token_configured: true, active: false,
      health: { reachable: true, status: "ok", error: null },
    },
    {
      id: "dead-1", name: "Old box", url: "http://192.168.1.99:8765",
      source: "saved", token_configured: false, active: false,
      health: { reachable: false, status: null, error: "ECONNREFUSED" },
    },
  ],
};

function registryFetch(onPost?: (body: unknown) => void) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/dev/runner-connection") && init?.method === "POST") {
      onPost?.(JSON.parse(String(init.body)));
      return Response.json(REGISTRY);
    }
    if (url.includes("/api/dev/runner-connection")) return Response.json(REGISTRY);
    return Response.json({
      service: "blender-bench-runner", status: "degraded", hostname: "RUNNER-PC",
      auth_required: false, openrouter_key_configured: true, openrouter_key_persisted: true,
      blender: { configured: true, exists: true, path: "C:/Blender/blender.exe" },
      mcp: {
        ready: false, lifecycle: "per-eval", port: 9876,
        distribution: "Blender Lab", release: "1.0.0",
        bridge: { present: false, command: "uvx", version: null },
        addon: { present: false, version: null },
        bootstrap: { present: true },
      },
      queue: { running: 0, pending: 0, paused: false },
    });
  });
}

it("lists every runner with its own health so a dead one does not hide the others", async () => {
  vi.stubGlobal("fetch", registryFetch());
  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: /RUNNER (DEGRADED|ONLINE|OFFLINE)/i }));

  expect(await screen.findByText("Renderbox")).toBeTruthy();
  expect(screen.getByText("Old box")).toBeTruthy();
  // The unreachable runner is reported, not omitted.
  expect(screen.getByRole("listitem", { name: /Old box/i }).textContent).toMatch(/OFFLINE|UNREACHABLE/i);
  expect(screen.getByRole("listitem", { name: /Renderbox/i }).textContent).toMatch(/OK|ONLINE/i);
});

it("switches the active runner from the list", async () => {
  const posted: unknown[] = [];
  vi.stubGlobal("fetch", registryFetch((body) => posted.push(body)));
  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: /RUNNER (DEGRADED|ONLINE|OFFLINE)/i }));

  fireEvent.click(await screen.findByRole("button", { name: /USE Renderbox/i }));

  await waitFor(() => expect(posted).toContainEqual({ action: "activate", id: "lan-1" }));
});

it("shows runner capabilities compactly", () => {
  render(<CapabilitiesSummary capabilities={{
    gpu: [{ name: "RTX 4090", vram_gb: 24, driver: "1" }],
    tools: {
      node: { pinned: "22.14.0", installed: "22.14.0", status: "ok", optional: false, ok: true },
      brush: { pinned: "0.3", installed: null, status: "missing", optional: true, ok: false, why: "not installed" },
      blender: { pinned: "5.3", installed: "5.2.1", status: "mismatch", optional: false, ok: false },
    },
    job_types: { "optimize-glb": "ok", splat: "missing: brush" },
  }} />);
  const text = screen.getByTestId("runner-capabilities").textContent ?? "";
  expect(text).toContain("RTX 4090 24GB");
  expect(text).toMatch(/NODE 22\.14\.0/);
  expect(text).toMatch(/BRUSH OPTIONAL/);
  expect(text).toMatch(/BLENDER MISMATCH/);
  expect(text).toContain("optimize-glb:OK splat:NO");
});


it("lists named keys per route, switches the one in use and adds another without echoing it", async () => {
  const calls: { method: string; url: string; body: unknown }[] = [];
  let slots = [
    { id: "default", name: "Anthropic", allowance_usd: 100, persisted: true, active: true },
    { id: "anthropic-200-ab12cd", name: "Anthropic 200", allowance_usd: 200, persisted: true, active: false },
  ];
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/api/dev/runner-connection")) return Response.json(REGISTRY);
    if (url.includes("/api/settings/anthropic/keys")) {
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/activate")) slots = slots.map((s) => ({ ...s, active: url.includes(s.id) }));
      return Response.json({ route: "anthropic", active: null, slots });
    }
    return Response.json({
      service: "blender-bench-runner", status: "ok", hostname: "RUNNER-PC",
      auth_required: false, openrouter_key_configured: true, anthropic_key_configured: true,
      blender: { configured: true, exists: true, path: "C:/Blender/blender.exe" },
      mcp: { ready: true, lifecycle: "per-eval", port: 9876, distribution: "Blender Lab", release: "1.0.0",
        bridge: { present: true, command: "x", version: "1" }, addon: { present: true, version: "1" }, bootstrap: { present: true } },
      queue: { running: 0, pending: 0, paused: false },
      key_slots: { anthropic: { active: slots.find((s) => s.active)?.id ?? null, slots } },
    });
  }));
  render(<RunnerConnectionPanel onConnected={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: /RUNNER ONLINE/i }));

  const list = await screen.findByRole("list", { name: "Anthropic keys" });
  expect(list.textContent).toContain("Anthropic 200");
  expect(screen.getByRole("listitem", { name: "Anthropic" }).textContent).toContain("IN USE");

  fireEvent.click(screen.getByRole("button", { name: "USE Anthropic 200" }));
  await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/dev/runner/api/settings/anthropic/keys/anthropic-200-ab12cd/activate") && c.method === "POST")).toBe(true));
  await waitFor(() => expect(screen.getByRole("listitem", { name: "Anthropic 200" }).textContent).toContain("IN USE"));

  fireEvent.click(screen.getByRole("button", { name: "+ ADD ANOTHER ANTHROPIC KEY" }));
  const form = screen.getByRole("form", { name: "Add another Anthropic key" });
  fireEvent.change(form.querySelector("input[maxlength]") as HTMLInputElement, { target: { value: "Anthropic spare" } });
  fireEvent.change(form.querySelector("input[type=password]") as HTMLInputElement, { target: { value: "fake-anthropic-spare-browser-secret" } });
  fireEvent.change(screen.getAllByPlaceholderText("no limit").at(-1) as HTMLInputElement, { target: { value: "50" } });
  fireEvent.click(screen.getByRole("button", { name: "ADD KEY" }));
  await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/settings/anthropic/keys"))?.body)
    .toEqual({ name: "Anthropic spare", api_key: "fake-anthropic-spare-browser-secret", allowance_usd: 50 }));
  await waitFor(() => expect(document.body.textContent).not.toContain("fake-anthropic-spare-browser-secret"));
  expect(document.body.textContent).toContain("Choose USE to make runs use it.");
});
