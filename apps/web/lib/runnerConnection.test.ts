import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addRunner,
  loadRunnerConnection,
  loadRunnerRegistry,
  removeRunner,
  runnerConnectionSummary,
  runnerRegistrySummary,
  saveRunnerConnection,
  setActiveRunner,
} from "./runnerConnection";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-runner-connection-"));
  process.env.BENCH_RUNNER_CONFIG_FILE = path.join(tempDir, "runner.json");
  delete process.env.BENCH_CONSOLE_URL;
  delete process.env.BENCH_CONSOLE_TOKEN;
});

afterEach(() => {
  delete process.env.BENCH_RUNNER_CONFIG_FILE;
  delete process.env.BENCH_CONSOLE_URL;
  delete process.env.BENCH_CONSOLE_TOKEN;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("runner connection persistence", () => {
  it("falls back to the loopback runner", () => {
    expect(loadRunnerConnection()).toEqual({
      url: "http://127.0.0.1:8765",
      token: "",
      source: "default",
    });
  });

  it("saves a normalized URL, preserves an omitted token, and never summarizes the token", () => {
    saveRunnerConnection({ url: "http://runner-pc.local:8765/", token: "secret" });
    expect(loadRunnerConnection()).toMatchObject({
      url: "http://runner-pc.local:8765",
      token: "secret",
      source: "saved",
    });

    saveRunnerConnection({ url: "http://192.168.1.50:9000", token: undefined });
    expect(loadRunnerConnection().token).toBe("secret");
    expect(runnerConnectionSummary()).toEqual({
      url: "http://192.168.1.50:9000",
      source: "saved",
      token_configured: true,
      editable: true,
    });
    expect(JSON.stringify(runnerConnectionSummary())).not.toContain("secret");
  });

  it("clears a saved token explicitly", () => {
    saveRunnerConnection({ url: "http://runner:8765", token: "secret" });
    saveRunnerConnection({ url: "http://runner:8765", clearToken: true });
    expect(loadRunnerConnection().token).toBe("");
  });

  it("seeds the active runner from the environment when nothing is saved", () => {
    process.env.BENCH_CONSOLE_URL = "http://environment:9999/base/";
    process.env.BENCH_CONSOLE_TOKEN = "env-token";

    expect(loadRunnerConnection()).toEqual({
      url: "http://environment:9999/base",
      token: "env-token",
      source: "environment",
    });
  });

  it("keeps the environment runner editable so the UI can always repoint it", () => {
    process.env.BENCH_CONSOLE_URL = "http://environment:9999";
    expect(runnerConnectionSummary().editable).toBe(true);
  });

  it("lets a saved runner win over the environment seed", () => {
    // Regression: dev-stack.ps1 sets BENCH_CONSOLE_URL, which used to pin the LAN
    // Eval Lab to the local console with no UI escape (source:environment,
    // editable:false). The env var must seed, never lock.
    process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:8766";
    saveRunnerConnection({ url: "http://192.168.50.20:8765", token: "runner-token" });

    expect(loadRunnerConnection()).toMatchObject({
      url: "http://192.168.50.20:8765",
      token: "runner-token",
      source: "saved",
    });
  });

  it.each([
    "ftp://runner:8765",
    "http://user:pass@runner:8765",
    "http://runner:8765/path?token=oops",
    "http://runner:8765/path#fragment",
    "runner:8765",
  ])("rejects unsafe or malformed URL %s", (url) => {
    expect(() => saveRunnerConnection({ url, token: "x" })).toThrow(/runner URL/i);
  });
});

describe("runner registry", () => {
  it("holds several runners at once and remembers which is active", () => {
    const local = addRunner({ name: "Local", url: "http://127.0.0.1:8766" });
    const lan = addRunner({ name: "Renderbox", url: "http://192.168.50.20:8765", token: "lan-token" });
    expect(local.runners).toHaveLength(1);
    expect(lan.runners).toHaveLength(2);

    setActiveRunner(lan.runners[1].id);
    expect(loadRunnerConnection()).toMatchObject({
      url: "http://192.168.50.20:8765",
      token: "lan-token",
    });

    const summary = runnerRegistrySummary();
    expect(summary.runners.find((r) => r.active)?.name).toBe("Renderbox");
    expect(summary.runners.map((r) => r.name)).toEqual(["Local", "Renderbox"]);
  });

  it("surfaces the environment runner as a selectable entry, not a lock", () => {
    process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:8766";
    const added = addRunner({ name: "Renderbox", url: "http://192.168.50.20:8765" });
    setActiveRunner(added.runners.find((r) => r.name === "Renderbox")!.id);

    const summary = runnerRegistrySummary();
    expect(summary.editable).toBe(true);
    // The env console stays available to switch back to...
    expect(summary.runners.some((r) => r.url === "http://127.0.0.1:8766")).toBe(true);
    // ...but does not seize the active slot.
    expect(summary.runners.find((r) => r.active)?.url).toBe("http://192.168.50.20:8765");
  });

  it("can switch back to the environment runner after other runners are saved", () => {
    // Caught by driving the real UI: selecting the env entry cleared active_id,
    // and resolution then fell through to the first SAVED runner — so the env
    // console became unselectable the moment any runner was saved.
    process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:8766";
    const added = addRunner({ name: "Renderbox", url: "http://192.168.50.20:8765" });
    setActiveRunner(added.runners.find((r) => r.name === "Renderbox")!.id);

    const envId = loadRunnerRegistry().find((r) => r.source === "environment")!.id;
    setActiveRunner(envId);

    expect(loadRunnerConnection().url).toBe("http://127.0.0.1:8766");
    expect(runnerRegistrySummary().runners.find((r) => r.active)?.url).toBe("http://127.0.0.1:8766");
  });

  it("does not clobber a saved runner when saving while the env seed is active", () => {
    // The legacy save resolved its write target over SAVED runners only, so an
    // active env seed missed the lookup and fell through to runners[0] —
    // silently overwriting an unrelated runner's url, name, and token.
    process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:8766";
    const added = addRunner({ name: "Renderbox", url: "http://192.168.50.20:8765", token: "lan-token" });
    const renderboxId = added.runners.find((r) => r.name === "Renderbox")!.id;
    setActiveRunner(loadRunnerRegistry().find((r) => r.source === "environment")!.id);

    saveRunnerConnection({ url: "http://127.0.0.1:8766", token: "local-token" });

    expect(loadRunnerRegistry().find((r) => r.id === renderboxId)).toMatchObject({
      url: "http://192.168.50.20:8765",
      token: "lan-token",
    });
  });

  it("never lends one runner's token to another", () => {
    // Saving with the env seed active and no token typed used to inherit
    // runners[0]'s token — handing the local console the LAN runner's secret.
    process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:8766";
    addRunner({ name: "Renderbox", url: "http://192.168.50.20:8765", token: "lan-token" });
    setActiveRunner(loadRunnerRegistry().find((r) => r.source === "environment")!.id);

    saveRunnerConnection({ url: "http://127.0.0.1:8766" });

    expect(loadRunnerConnection()).toMatchObject({ url: "http://127.0.0.1:8766", token: "" });
  });

  it("does not duplicate the environment runner when it is already saved", () => {
    process.env.BENCH_CONSOLE_URL = "http://127.0.0.1:8766/";
    addRunner({ name: "Same box", url: "http://127.0.0.1:8766" });
    expect(loadRunnerRegistry().filter((r) => r.url === "http://127.0.0.1:8766")).toHaveLength(1);
  });

  it("migrates a v1 single-connection file into the registry", () => {
    fs.writeFileSync(
      process.env.BENCH_RUNNER_CONFIG_FILE!,
      JSON.stringify({ version: 1, url: "http://192.168.50.20:8765", token: "old-token" }),
    );
    const runners = loadRunnerRegistry();
    expect(runners).toHaveLength(1);
    expect(runners[0]).toMatchObject({ url: "http://192.168.50.20:8765", token: "old-token" });
    expect(loadRunnerConnection().token).toBe("old-token");
  });

  it("falls back to another runner when the active one is removed", () => {
    const first = addRunner({ name: "One", url: "http://one:8765" });
    const second = addRunner({ name: "Two", url: "http://two:8765" });
    const twoId = second.runners.find((r) => r.name === "Two")!.id;
    setActiveRunner(twoId);
    removeRunner(twoId);

    expect(runnerRegistrySummary().runners).toHaveLength(1);
    expect(loadRunnerConnection().url).toBe("http://one:8765");
    void first;
  });

  it("ignores a malformed environment seed instead of sinking the registry", () => {
    // A typo in dev-stack's env var must not 500 the whole Eval Lab.
    process.env.BENCH_CONSOLE_URL = "not-a-url";
    addRunner({ name: "Renderbox", url: "http://192.168.50.20:8765" });

    expect(() => loadRunnerRegistry()).not.toThrow();
    expect(loadRunnerRegistry().map((r) => r.url)).toEqual(["http://192.168.50.20:8765"]);
    expect(loadRunnerConnection().url).toBe("http://192.168.50.20:8765");
  });

  it("never exposes tokens through the registry summary", () => {
    addRunner({ name: "Renderbox", url: "http://192.168.50.20:8765", token: "super-secret" });
    const serialized = JSON.stringify(runnerRegistrySummary());
    expect(serialized).not.toContain("super-secret");
    expect(runnerRegistrySummary().runners[0].token_configured).toBe(true);
  });
});
