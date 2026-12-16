import "server-only";

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultRepoRoot } from "./repoRoot";

const DEFAULT_RUNNER = "http://127.0.0.1:8765";

export type RunnerConnectionSource = "environment" | "saved" | "default";

export type RunnerConnection = {
  url: string;
  token: string;
  source: RunnerConnectionSource;
};

export type RunnerConnectionSummary = {
  url: string;
  source: RunnerConnectionSource;
  token_configured: boolean;
  editable: boolean;
};

/** One runner the operator can select. `token` is server-only — never summarized. */
export type RunnerEntry = {
  id: string;
  name: string;
  url: string;
  token: string;
  source: RunnerConnectionSource;
};

export type RunnerEntrySummary = {
  id: string;
  name: string;
  url: string;
  source: RunnerConnectionSource;
  token_configured: boolean;
  active: boolean;
};

export type RunnerRegistrySummary = {
  runners: RunnerEntrySummary[];
  active_id: string | null;
  editable: boolean;
};

/** The environment seed's stable id. Not persisted — recomputed per read. */
const ENV_RUNNER_ID = "environment";

type SavedConnection = {
  version: 1;
  url: string;
  token: string;
};

type SavedRunner = { id: string; name: string; url: string; token: string };

type SavedRegistry = {
  version: 2;
  runners: SavedRunner[];
  active_id: string | null;
};

export function runnerConnectionFile(): string {
  return process.env.BENCH_RUNNER_CONFIG_FILE
    ? path.resolve(process.env.BENCH_RUNNER_CONFIG_FILE)
    : path.join(defaultRepoRoot(), "data", "runner-connection.json");
}

export function normalizeRunnerUrl(raw: string): string {
  const value = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Runner URL must be an absolute http:// or https:// URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Runner URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Runner URL must not contain embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Runner URL must not contain a query string or fragment.");
  }
  const suffix = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${suffix}`;
}

function defaultRunnerName(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Read the registry, migrating a v1 single-connection file in memory.
 *
 * Migration never writes on read — the file is rewritten only when the operator
 * next saves, so a read-only surface can't mutate state as a side effect.
 */
function readSavedRegistry(): SavedRegistry {
  const empty: SavedRegistry = { version: 2, runners: [], active_id: null };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(runnerConnectionFile(), "utf8"));
  } catch {
    return empty;
  }
  if (!raw || typeof raw !== "object") return empty;
  const value = raw as Partial<SavedRegistry> & Partial<SavedConnection>;

  if (value.version === 1) {
    if (typeof value.url !== "string" || typeof value.token !== "string") return empty;
    try {
      const url = normalizeRunnerUrl(value.url);
      const migrated: SavedRunner = {
        id: "migrated",
        name: defaultRunnerName(url),
        url,
        token: value.token,
      };
      return { version: 2, runners: [migrated], active_id: migrated.id };
    } catch {
      return empty;
    }
  }

  if (value.version !== 2 || !Array.isArray(value.runners)) return empty;
  const runners: SavedRunner[] = [];
  for (const entry of value.runners) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<SavedRunner>;
    if (typeof candidate.id !== "string" || typeof candidate.url !== "string") continue;
    try {
      runners.push({
        id: candidate.id,
        name: typeof candidate.name === "string" && candidate.name
          ? candidate.name
          : defaultRunnerName(candidate.url),
        url: normalizeRunnerUrl(candidate.url),
        token: typeof candidate.token === "string" ? candidate.token : "",
      });
    } catch {
      // A malformed entry must not sink the whole registry.
    }
  }
  const activeId = typeof value.active_id === "string" ? value.active_id : null;
  const selectable = activeId === ENV_RUNNER_ID || runners.some((r) => r.id === activeId);
  return { version: 2, runners, active_id: selectable ? activeId : null };
}

function writeRegistry(registry: SavedRegistry): void {
  const file = runnerConnectionFile();
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(registry, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
}

/** The active entry across saved runners AND the env seed.
 *
 * Order: an explicit choice (which may legitimately be the env seed), else the
 * first saved runner, else the env seed. Resolving only over saved runners made
 * the env console unselectable once anything was saved.
 */
function activeEntry(): RunnerEntry | null {
  const entries = loadRunnerRegistry();
  const { active_id: activeId } = readSavedRegistry();
  if (activeId) {
    const chosen = entries.find((entry) => entry.id === activeId);
    if (chosen) return chosen;
  }
  return entries.find((entry) => entry.source === "saved") ?? entries[0] ?? null;
}

/** The active runner among saved ones only — used when writing. */
function resolveActive(runners: SavedRunner[], activeId: string | null): SavedRunner | null {
  return runners.find((r) => r.id === activeId) ?? runners[0] ?? null;
}

function environmentRunner(): RunnerConnection | null {
  if (!process.env.BENCH_CONSOLE_URL) return null;
  try {
    return {
      url: normalizeRunnerUrl(process.env.BENCH_CONSOLE_URL),
      token: (process.env.BENCH_CONSOLE_TOKEN || "").trim(),
      source: "environment",
    };
  } catch {
    // A seed is a convenience, not a contract: a malformed value is ignored so
    // one bad env var cannot take down every runner surface.
    return null;
  }
}

/** The active runner. A saved choice always outranks the environment seed.
 *
 * BENCH_CONSOLE_URL seeds the default target (dev-stack sets it to the console
 * it just launched) but must never pin it: it previously outranked the saved
 * connection AND reported editable:false, which left the LAN Eval Lab hardwired
 * to the local console with no way to reach the real runner from the UI.
 */
export function loadRunnerConnection(): RunnerConnection {
  const active = activeEntry();
  if (active) return { url: active.url, token: active.token, source: active.source };
  return { url: DEFAULT_RUNNER, token: "", source: "default" };
}

/** One registered runner by id (the fleet views act on a run where it lives); null if unknown. */
export function loadRunnerConnectionById(id: string): RunnerConnection | null {
  const entry = loadRunnerRegistry().find((candidate) => candidate.id === id);
  return entry ? { url: entry.url, token: entry.token, source: entry.source } : null;
}

export function runnerConnectionSummary(): RunnerConnectionSummary {
  const connection = loadRunnerConnection();
  return {
    url: connection.url,
    source: connection.source,
    token_configured: Boolean(connection.token),
    editable: true,
  };
}

/** Every selectable runner: the saved ones, plus the environment seed.
 *
 * The env entry is appended only when its URL isn't already saved, so a console
 * the operator has also saved by hand appears once, not twice.
 */
export function loadRunnerRegistry(): RunnerEntry[] {
  const registry = readSavedRegistry();
  const entries: RunnerEntry[] = registry.runners.map((runner) => ({
    ...runner,
    source: "saved" as const,
  }));
  const env = environmentRunner();
  if (env && !entries.some((entry) => entry.url === env.url)) {
    entries.push({
      id: ENV_RUNNER_ID,
      name: defaultRunnerName(env.url),
      url: env.url,
      token: env.token,
      source: "environment",
    });
  }
  return entries;
}

function activeRunnerId(): string | null {
  return activeEntry()?.id ?? null;
}

export function runnerRegistrySummary(): RunnerRegistrySummary {
  const activeId = activeRunnerId();
  return {
    runners: loadRunnerRegistry().map((entry) => ({
      id: entry.id,
      name: entry.name,
      url: entry.url,
      source: entry.source,
      token_configured: Boolean(entry.token),
      active: entry.id === activeId,
    })),
    active_id: activeId,
    editable: true,
  };
}

export function addRunner(input: { name?: string; url: string; token?: string }): RunnerRegistrySummary {
  const url = normalizeRunnerUrl(input.url);
  const registry = readSavedRegistry();
  const existing = registry.runners.find((runner) => runner.url === url);
  if (existing) {
    existing.name = input.name?.trim() || existing.name;
    if (input.token !== undefined) existing.token = input.token.trim();
  } else {
    registry.runners.push({
      id: randomUUID(),
      name: input.name?.trim() || defaultRunnerName(url),
      url,
      token: (input.token || "").trim(),
    });
  }
  writeRegistry(registry);
  return runnerRegistrySummary();
}

export function setActiveRunner(id: string): RunnerRegistrySummary {
  const registry = readSavedRegistry();
  const known = registry.runners.some((runner) => runner.id === id)
    || loadRunnerRegistry().some((entry) => entry.id === id && entry.source === "environment");
  if (!known) throw new Error("Unknown runner.");
  // The env seed is a legitimate selection, so its id is persisted like any
  // other. Clearing active_id instead would fall through to the first saved
  // runner and make the env console unselectable.
  registry.active_id = id;
  writeRegistry(registry);
  return runnerRegistrySummary();
}

export function removeRunner(id: string): RunnerRegistrySummary {
  const registry = readSavedRegistry();
  const next = registry.runners.filter((runner) => runner.id !== id);
  if (next.length === registry.runners.length) throw new Error("Unknown runner.");
  registry.runners = next;
  if (registry.active_id === id) registry.active_id = null;
  writeRegistry(registry);
  return runnerRegistrySummary();
}

/** Update the active runner in place (or create the first one).
 *
 * Kept as the single-connection entry point the settings route already speaks;
 * an omitted token preserves the stored one so the UI can change a URL without
 * re-entering the pairing token.
 */
export function saveRunnerConnection(input: {
  url: string;
  token?: string;
  clearToken?: boolean;
}): RunnerConnectionSummary {
  const url = normalizeRunnerUrl(input.url);
  const registry = readSavedRegistry();
  // Only a SAVED runner can be edited in place. The env seed isn't a stored
  // record, so saving while it is active must create a new runner — resolving
  // over saved runners alone would miss and clobber runners[0], overwriting an
  // unrelated runner's url/name and lending it that runner's token.
  const active = registry.active_id === ENV_RUNNER_ID
    ? null
    : resolveActive(registry.runners, registry.active_id);
  const token = input.clearToken
    ? ""
    : input.token === undefined
      ? active?.token || ""
      : input.token.trim();

  if (active) {
    active.url = url;
    active.name = defaultRunnerName(url);
    active.token = token;
    registry.active_id = active.id;
  } else {
    const created: SavedRunner = {
      id: randomUUID(),
      name: defaultRunnerName(url),
      url,
      token,
    };
    registry.runners.push(created);
    registry.active_id = created.id;
  }
  writeRegistry(registry);
  return runnerConnectionSummary();
}
