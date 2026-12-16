"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import styles from "./RunnerConnectionPanel.module.css";
import { PROVIDER_ROUTES, type ProviderRoute } from "@/lib/providerRoutes";
import { MONTHLY_BUDGETS_USD } from "@/lib/evalWorkspace";

type RunnerSource = "environment" | "saved" | "default";

type RunnerRow = {
  id: string;
  name: string;
  url: string;
  source: RunnerSource;
  token_configured: boolean;
  active: boolean;
  health?: { reachable: boolean; status: string | null; error: string | null };
};

type ConnectionSummary = {
  url?: string;
  source?: RunnerSource;
  token_configured?: boolean;
  editable: boolean;
  active_id?: string | null;
  runners?: RunnerRow[];
};

type RunnerHealth = {
  service: string;
  version: number;
  status: "ok" | "degraded";
  hostname: string;
  auth_required: boolean;
  openrouter_key_configured: boolean;
  openrouter_key_persisted: boolean;
  /** Absent on runners that predate direct Anthropic routing. */
  anthropic_key_configured?: boolean;
  anthropic_key_persisted?: boolean;
  /** Absent on runners that predate direct OpenAI routing. */
  openai_key_configured?: boolean;
  openai_key_persisted?: boolean;
  /** Absent on runners that predate direct Google routing; true for a Gemini key or a Vertex AI project. */
  google_key_configured?: boolean;
  google_key_persisted?: boolean;
  blender: {
    configured: boolean;
    exists: boolean;
    path: string | null;
    error?: string | null;
  };
  mcp: {
    ready: boolean;
    distribution: string;
    release: string;
    lifecycle: "per-eval";
    port: number;
    bridge: { present: boolean; command: string | null; version: string | null };
    addon: { present: boolean; version: string | null };
    bootstrap: { present: boolean };
  };
  queue: { running: number; pending: number; paused: boolean };
  /** Named keys per route, one active (absent on runners that predate key slots). Never a key value. */
  key_slots?: Record<string, { active: string | null; slots: KeySlot[] }>;
  /** Absent on runners that predate runner-workhorse-006. */
  capabilities?: {
    gpu: { name: string; vram_gb: number | null; driver: string | null }[];
    tools: Record<string, { pinned: string; installed: string | null; status: "ok" | "missing" | "mismatch"; optional: boolean; ok: boolean; why?: string }>;
    job_types: Record<string, string>;
  };
};

/** Compact capabilities line: GPU, each pinned tool's state, and which job types can run here. */
export function CapabilitiesSummary({ capabilities }: { capabilities?: RunnerHealth["capabilities"] }) {
  if (!capabilities || !capabilities.tools) return null;
  const gpu = capabilities.gpu[0];
  return (
    <div className={styles.meta} data-testid="runner-capabilities">
      <span>GPU <b>{gpu ? `${gpu.name}${gpu.vram_gb ? ` ${gpu.vram_gb}GB` : ""}` : "NONE"}</b></span>
      {Object.entries(capabilities.tools).map(([name, t]) => (
        <span key={name} title={t.why ?? ""}>{name.toUpperCase()} <b>{t.ok ? (t.pinned === "lockfile" ? "OK" : (t.installed ?? "OK")) : t.optional && t.status === "missing" ? "OPTIONAL" : t.status.toUpperCase()}</b></span>
      ))}
      <span>JOBS <b>{Object.entries(capabilities.job_types).map(([n, v]) => `${n}:${v === "ok" ? "OK" : "NO"}`).join(" ") || "NONE"}</b></span>
    </div>
  );
}

type KeySlot = { id: string; name: string; allowance_usd: number | null; persisted: boolean; active: boolean };

type HealthState = "checking" | "online" | "degraded" | "offline" | "unauthorized";

/** Each provider route keeps its own runner-side key (anthropic/*, openai/* and google/*
 *  models call their vendor directly; everything else goes through OpenRouter). */
type ProviderKeyRoute = ProviderRoute;

const EMPTY_KEYS = Object.fromEntries(PROVIDER_ROUTES.map(({ route }) => [route, ""])) as Record<ProviderKeyRoute, string>;

/** Health reports `<route>_key_configured`; a runner too old to know a route omits it. */
function keyConfigured(health: RunnerHealth | null, route: ProviderKeyRoute): boolean {
  if (!health) return false;
  return health[`${route}_key_configured`] === true;
}

async function readJson(response: Response): Promise<unknown> {
  const type = response.headers.get("content-type") || "";
  return type.includes("json") ? response.json() : null;
}

/** True only for a plain-HTTP address that leaves this machine. */
function crossesPlainHttp(url: string): boolean {
  return url.startsWith("http://") && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(url);
}

function errorText(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return fallback;
}

export default function RunnerConnectionPanel({ onConnected }: { onConnected: () => void }) {
  const [open, setOpen] = useState(false);
  // The Run tab's "allowance reached" notice opens this panel so the allowance can be changed where keys live.
  useEffect(() => {
    const openPanel = () => setOpen(true);
    window.addEventListener("bench:open-runner-connection", openPanel);
    return () => window.removeEventListener("bench:open-runner-connection", openPanel);
  }, []);
  const [summary, setSummary] = useState<ConnectionSummary | null>(null);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [providerKeys, setProviderKeys] = useState<Record<ProviderKeyRoute, string>>(EMPTY_KEYS);
  const [health, setHealth] = useState<RunnerHealth | null>(null);
  const [state, setState] = useState<HealthState>("checking");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  /** Route whose ADD ANOTHER KEY form is open, and that form's fields. */
  const [addRoute, setAddRoute] = useState<ProviderKeyRoute | null>(null);
  const [addName, setAddName] = useState("");
  const [addKey, setAddKey] = useState("");
  const [addAllowance, setAddAllowance] = useState("");
  const [allowanceDrafts, setAllowanceDrafts] = useState<Record<string, string>>({});

  /** Adopt a response's URL only when it actually carries one — a registry-only
   *  body would otherwise blank the field the panel renders from. */
  const applyUrl = useCallback((next: ConnectionSummary | null) => {
    if (typeof next?.url === "string") setUrl(next.url);
  }, []);

  const testHealth = useCallback(async () => {
    setState("checking");
    setMessage(null);
    try {
      const response = await fetch("/api/dev/runner/api/health", { cache: "no-store" });
      const body = await readJson(response);
      if (!response.ok) {
        setHealth(null);
        if (response.status === 401) {
          setState("unauthorized");
          setMessage("Pairing token rejected or missing. Enter the token printed by the runner setup script.");
          setOpen(true);
        } else {
          setState("offline");
          setMessage(errorText(body, `Health check failed (${response.status}).`));
        }
        return false;
      }
      const next = body as RunnerHealth;
      if (next?.service !== "blender-bench-runner") {
        setHealth(null);
        setState("offline");
        setMessage("The configured address did not identify itself as a Blender-Bench runner.");
        return false;
      }
      setHealth(next);
      setState(next.status === "ok" ? "online" : "degraded");
      if (next.status === "degraded") {
        const missing = [
          !next.blender.exists && "Blender",
          !next.mcp?.ready && "Blender MCP",
          // One provider key is enough for its own route's models.
          !PROVIDER_ROUTES.some(({ route }) => keyConfigured(next, route))
            && `an ${PROVIDER_ROUTES.map(({ label }) => label).join(", ").replace(/, ([^,]*)$/, " or $1")} key`,
        ].filter(Boolean).join(" and ");
        setMessage(missing ? `Runner reachable; setup still needs ${missing}.` : "Runner reachable but not ready.");
      }
      return true;
    } catch {
      setHealth(null);
      setState("offline");
      setMessage("Runner is unreachable. Check its address, firewall, and setup window.");
      return false;
    }
  }, []);

  /** Reload the registry with per-runner health. One dead runner still lists. */
  const loadRegistry = useCallback(async (): Promise<ConnectionSummary | null> => {
    const response = await fetch("/api/dev/runner-connection?health=1", { cache: "no-store" });
    const body = await readJson(response);
    if (!response.ok) throw new Error(errorText(body, "Could not load runner settings."));
    return body as ConnectionSummary;
  }, []);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const next = await loadRegistry();
        if (!live || !next) return;
        setSummary(next);
        applyUrl(next);
        await testHealth();
      } catch (error) {
        if (!live) return;
        setState("offline");
        setMessage(error instanceof Error ? error.message : "Could not load runner settings.");
      }
    })();
    return () => { live = false; };
  }, [testHealth, loadRegistry, applyUrl]);

  async function activateRunner(id: string) {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/dev/runner-connection", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "activate", id }),
      });
      const body = await readJson(response);
      if (!response.ok) throw new Error(errorText(body, "Could not switch runner."));
      const next = body as ConnectionSummary;
      setSummary(next);
      applyUrl(next);
      const connected = await testHealth();
      const refreshed = await loadRegistry();
      if (refreshed) setSummary(refreshed);
      if (connected) onConnected();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not switch runner.");
    } finally {
      setBusy(false);
    }
  }

  async function forgetRunner(id: string) {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/dev/runner-connection", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "remove", id }),
      });
      const body = await readJson(response);
      if (!response.ok) throw new Error(errorText(body, "Could not remove runner."));
      setSummary(body as ConnectionSummary);
      const refreshed = await loadRegistry();
      if (refreshed) {
        setSummary(refreshed);
        applyUrl(refreshed);
      }
      await testHealth();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not remove runner.");
    } finally {
      setBusy(false);
    }
  }

  async function addRunnerFromForm() {
    if (!url.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/dev/runner-connection", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "add",
          url: url.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
        }),
      });
      const body = await readJson(response);
      if (!response.ok) throw new Error(errorText(body, "Could not add runner."));
      setSummary(body as ConnectionSummary);
      setToken("");
      const refreshed = await loadRegistry();
      if (refreshed) setSummary(refreshed);
      setMessage("Runner added. Choose USE to make it active.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not add runner.");
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!summary?.editable) return;
    setBusy(true);
    setMessage(null);
    try {
      const payload: { url: string; token?: string; clear_token: boolean } = {
        url,
        clear_token: clearToken,
      };
      if (token.trim()) payload.token = token.trim();
      const response = await fetch("/api/dev/runner-connection", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await readJson(response);
      if (!response.ok) throw new Error(errorText(body, "Could not save runner settings."));
      const next = body as ConnectionSummary;
      setSummary(next);
      applyUrl(next);
      setToken("");
      setClearToken(false);
      const connected = await testHealth();
      if (connected) onConnected();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save runner settings.");
    } finally {
      setBusy(false);
    }
  }

  function setProviderKey(route: ProviderKeyRoute, value: string) {
    setProviderKeys((current) => ({ ...current, [route]: value }));
  }

  async function saveProviderKey(event: FormEvent, route: ProviderKeyRoute, label: string) {
    event.preventDefault();
    const value = providerKeys[route].trim();
    if (!value) return;
    setKeyBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/dev/runner/api/settings/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: value }),
      });
      const body = await readJson(response);
      if (!response.ok) throw new Error(errorText(body, `Could not save the ${label} key.`));
      setProviderKey(route, "");
      await testHealth();
      setMessage(`${label} key protected on the runner for this Windows user.`);
      onConnected();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : `Could not save the ${label} key.`);
    } finally {
      setKeyBusy(false);
    }
  }

  async function clearProviderKey(route: ProviderKeyRoute, label: string) {
    setKeyBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/dev/runner/api/settings/${route}`, { method: "DELETE" });
      const body = await readJson(response);
      if (!response.ok) throw new Error(errorText(body, `Could not clear the ${label} key.`));
      setProviderKey(route, "");
      await testHealth();
      setMessage(`${label} key removed from the runner.`);
      onConnected();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : `Could not clear the ${label} key.`);
    } finally {
      setKeyBusy(false);
    }
  }

  /** One call for every key-slot action; the reply is the route's slots, the health re-read shows them. */
  async function slotRequest(route: ProviderKeyRoute, label: string, method: string, path: string, body: unknown, done: string): Promise<boolean> {
    setKeyBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/dev/runner/api/settings/${route}/keys${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      const reply = await readJson(response);
      if (!response.ok) throw new Error(errorText(reply, `Could not update the ${label} keys.`));
      await testHealth();
      setMessage(done);
      onConnected();
      return true;
    } catch (error) {
      setMessage(error instanceof Error ? error.message : `Could not update the ${label} keys.`);
      return false;
    } finally {
      setKeyBusy(false);
    }
  }

  async function addSlot(event: FormEvent, route: ProviderKeyRoute, label: string) {
    event.preventDefault();
    const name = addName.trim();
    const key = addKey.trim();
    if (!name || !key) return;
    const allowance = addAllowance.trim() === "" ? null : Number(addAllowance);
    if (allowance !== null && !(allowance >= 0)) { setMessage("Allowance must be a number of US dollars."); return; }
    const ok = await slotRequest(route, label, "POST", "", { name, api_key: key, allowance_usd: allowance },
      `${name} saved on ${activeName ?? "the runner"}. Choose USE to make runs use it.`);
    setAddKey("");
    if (ok) { setAddName(""); setAddAllowance(""); setAddRoute(null); }
  }

  const activeRunner = summary?.runners?.find((runner) => runner.active) ?? null;
  const activeName = activeRunner?.name ?? null;
  const keysReady = health ? PROVIDER_ROUTES.filter(({ route }) => keyConfigured(health, route)).length : null;
  const label = state === "online" ? "RUNNER ONLINE"
    : state === "degraded" ? "RUNNER DEGRADED"
    : state === "unauthorized" ? "RUNNER UNAUTHORIZED"
    : state === "offline" ? "RUNNER OFFLINE"
    : "RUNNER CHECKING";

  return (
    <div className={styles.root}>
      <button
        type="button"
        className={`${styles.statusButton} ${styles[state]}`}
        aria-expanded={open}
        title="Runner connection and provider keys"
        onClick={() => setOpen((value) => !value)}
      >
        {`${label}${activeName ? ` · ${activeName}` : ""}${keysReady !== null ? ` · KEYS ${keysReady}/${PROVIDER_ROUTES.length}` : ""} · ${open ? "CLOSE ▴" : "RUNNER & KEYS ▾"}`}
      </button>
      {open && (
        <section className={styles.panel} aria-label="Runner connection">
          <div className={styles.heading}>
            <div><b>RUNNER CONNECTION</b><small>Execution stays on the selected machine.</small></div>
            <button type="button" aria-label="Close runner connection" onClick={() => setOpen(false)}>×</button>
          </div>
          {(summary?.runners?.length ?? 0) > 0 && (
            <ul className={styles.runnerList} aria-label="Runners">
              {summary?.runners?.map((runner) => {
                const health = runner.health;
                const badge = !health
                  ? "—"
                  : !health.reachable
                    ? "OFFLINE"
                    : health.status === "ok"
                      ? "OK"
                      : health.status === "degraded"
                        ? "DEGRADED"
                        : "UNKNOWN";
                return (
                  <li key={runner.id} aria-label={runner.name} className={runner.active ? styles.runnerActive : undefined}>
                    <div className={styles.runnerMain}>
                      <b>{runner.name}</b>
                      <small>{runner.url}</small>
                    </div>
                    <span className={styles.runnerBadge} data-health={badge.toLowerCase()}>{badge}</span>
                    {runner.active
                      ? <span className={styles.runnerActiveTag}>ACTIVE</span>
                      : <button type="button" disabled={busy} onClick={() => void activateRunner(runner.id)}>
                          USE {runner.name}
                        </button>}
                    {runner.source === "saved" && (
                      <button
                        type="button"
                        aria-label={`Forget ${runner.name}`}
                        disabled={busy}
                        onClick={() => void forgetRunner(runner.id)}
                      >
                        ×
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <form onSubmit={save}>
            <label>
              RUNNER URL
              <input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                disabled={!summary?.editable}
                placeholder="http://192.168.1.50:8765"
                autoCapitalize="off"
                spellCheck={false}
              />
            </label>
            <label>
              PAIRING TOKEN
              <input
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                disabled={!summary?.editable || clearToken}
                placeholder={summary?.token_configured ? "Saved — leave blank to keep" : "Paste token from runner"}
                autoComplete="off"
              />
            </label>
            <label className={styles.clear}>
              <input
                type="checkbox"
                checked={clearToken}
                onChange={(event) => setClearToken(event.target.checked)}
                disabled={!summary?.editable || !summary?.token_configured}
              />
              CLEAR SAVED TOKEN
            </label>
            <div className={styles.actions}>
              <button type="button" onClick={() => void testHealth()} disabled={busy}>TEST</button>
              <button type="button" onClick={() => void addRunnerFromForm()} disabled={busy || !url.trim()}>ADD AS NEW</button>
              <button type="submit" disabled={busy || !summary?.editable}>{busy ? "SAVING…" : "SAVE & TEST"}</button>
            </div>
          </form>
          <div className={styles.keysHead}>
            <b>PROVIDER KEYS</b>
            <small>Saved on {activeName ?? "the active runner"} only, encrypted for its Windows user. Each runner keeps its own keys.</small>
          </div>
          {PROVIDER_ROUTES.map(({ route, label, keyPlaceholder: placeholder }) => {
            const configured = keyConfigured(health, route);
            const slotState = health?.key_slots?.[route];
            const slots = slotState?.slots ?? [];
            const named = slots.some((slot) => slot.id !== "default");
            const mainSaved = slots.some((slot) => slot.id === "default" && slot.persisted);
            return (
              <div key={route} className={styles.routeKeys}>
              <form className={styles.keyForm} onSubmit={(event) => void saveProviderKey(event, route, label)}>
                <span className={styles.keyState} data-ready={health ? String(configured) : "unknown"}>{!health ? "UNKNOWN" : configured ? "SAVED" : "NOT SET"}</span>
                <label>
                  {label.toUpperCase()} API KEY
                  <input
                    type="password"
                    value={providerKeys[route]}
                    onChange={(event) => setProviderKey(route, event.target.value)}
                    placeholder={named ? (mainSaved ? "Main key saved on runner · paste to replace" : "Main key (optional)") : configured ? "Saved on runner · paste to replace" : placeholder}
                    autoComplete="off"
                  />
                </label>
                <div className={styles.keyActions}>
                  <button type="button" aria-label={`Clear ${label} key`} onClick={() => void clearProviderKey(route, label)} disabled={keyBusy || !configured}>CLEAR KEY</button>
                  <button type="submit" disabled={keyBusy || !providerKeys[route].trim()}>{keyBusy && providerKeys[route].trim() ? "SAVING…" : `SAVE ${label.toUpperCase()} KEY`}</button>
                </div>
              </form>
              {slotState && (named || slots.length > 0) && (
                <ul className={styles.slotList} aria-label={`${label} keys`}>
                  {slots.map((slot) => {
                    const draftKey = `${route}:${slot.id}`;
                    const draft = allowanceDrafts[draftKey] ?? (slot.allowance_usd == null ? "" : String(slot.allowance_usd));
                    const changed = draft.trim() !== (slot.allowance_usd == null ? "" : String(slot.allowance_usd));
                    return (
                      <li key={slot.id} aria-label={slot.name} className={slot.active ? styles.runnerActive : undefined}>
                        <div className={styles.runnerMain}>
                          <b>{slot.name}{slot.id === "default" ? " · main key" : ""}</b>
                          <small>{slot.persisted ? "key saved" : "no key saved"}</small>
                        </div>
                        <label className={styles.allowance} title="Monthly allowance (USD, calendar month UTC). Once the key's recorded spend reaches it (counted across every runner, deleted and archived runs included), no NEW paid run starts on it; runs already going finish, so the key can end up over by at most the run in flight on each runner. 0 blocks all paid runs on the key. Empty = no limit: the default key's $100 bar in RESULTS is only a guide until you set an allowance here.">
                          $/MONTH
                          <input
                            inputMode="decimal"
                            value={draft}
                            placeholder={slot.id === "default" && MONTHLY_BUDGETS_USD[route] != null ? `no limit (guide ${MONTHLY_BUDGETS_USD[route]})` : "no limit"}
                            aria-label={`${slot.name} monthly allowance in US dollars`}
                            onChange={(event) => setAllowanceDrafts((current) => ({ ...current, [draftKey]: event.target.value }))}
                          />
                        </label>
                        {changed && <button type="button" disabled={keyBusy} onClick={() => {
                          const value = draft.trim();
                          void slotRequest(route, label, "PUT", `/${encodeURIComponent(slot.id)}`,
                            value === "" ? { clear_allowance: true } : { allowance_usd: Number(value) },
                            `${slot.name} allowance ${value === "" ? "removed" : `set to ${value} a month`}.`)
                            .then((ok) => { if (ok) setAllowanceDrafts((current) => { const next = { ...current }; delete next[draftKey]; return next; }); });
                        }}>SET</button>}
                        {slot.active
                          ? <span className={styles.runnerActiveTag}>IN USE</span>
                          : <button type="button" disabled={keyBusy || !slot.persisted} onClick={() => void slotRequest(route, label, "POST", `/${encodeURIComponent(slot.id)}/activate`, undefined, `Runs on ${activeName ?? "this runner"} now use ${slot.name}.`)}>USE {slot.name}</button>}
                        {slot.id !== "default" && (
                          <button type="button" aria-label={`Delete ${slot.name}`} disabled={keyBusy} onClick={() => {
                            if (!window.confirm(`Delete the key "${slot.name}" from ${activeName ?? "this runner"}?${slot.active ? "\n\nIt is in use: ${label} runs will have no key until you choose another." : ""}`)) return;
                            void slotRequest(route, label, "DELETE", `/${encodeURIComponent(slot.id)}`, undefined, `${slot.name} deleted.`);
                          }}>×</button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {slotState && (addRoute === route ? (
                <form className={styles.addSlot} aria-label={`Add another ${label} key`} onSubmit={(event) => void addSlot(event, route, label)}>
                  <label>NAME<input value={addName} onChange={(event) => setAddName(event.target.value)} placeholder={`${label} 200`} maxLength={60} /></label>
                  <label>{label.toUpperCase()} KEY<input type="password" value={addKey} onChange={(event) => setAddKey(event.target.value)} placeholder={placeholder} autoComplete="off" /></label>
                  <label>$/MONTH<input inputMode="decimal" value={addAllowance} onChange={(event) => setAddAllowance(event.target.value)} placeholder="no limit" /></label>
                  <div className={styles.keyActions}>
                    <button type="button" onClick={() => { setAddRoute(null); setAddKey(""); }}>CANCEL</button>
                    <button type="submit" disabled={keyBusy || !addName.trim() || !addKey.trim()}>ADD KEY</button>
                  </div>
                </form>
              ) : (
                <div className={styles.addSlotToggle}>
                  <button type="button" disabled={keyBusy} onClick={() => { setAddRoute(route); setAddName(""); setAddKey(""); setAddAllowance(""); }}>+ ADD ANOTHER {label.toUpperCase()} KEY</button>
                </div>
              ))}
              </div>
            );
          })}
          {health?.capabilities && <CapabilitiesSummary capabilities={health.capabilities} />}
          <div className={styles.meta}>
            <span>SOURCE <b>{summary?.source || "loading"}</b></span>
            {health && <><span>HOST <b>{health.hostname}</b></span><span>BLENDER <b>{health.blender.exists ? "READY" : "MISSING"}</b></span><span>BLENDER MCP <b>{health.mcp?.ready ? `READY · OFFICIAL ${health.mcp.release}` : "MISSING"}</b></span>{PROVIDER_ROUTES.map(({ route, label }) => <span key={route}>{label.toUpperCase()} <b>{keyConfigured(health, route) ? "READY" : "MISSING"}</b></span>)}<span>QUEUE <b>{health.queue.running ? "RUNNING" : `${health.queue.pending} PENDING`}</b></span></>}
          </div>
          {crossesPlainHttp(url) && <p className={styles.warning}>API keys cross this plain-HTTP connection. Use it only on a trusted private LAN; the pairing token authenticates requests but does not encrypt traffic.</p>}
          {summary?.source === "environment" && <p className={styles.note}>Seeded from BENCH_CONSOLE_URL. Saving or choosing another runner overrides it — the env var only supplies the default.</p>}
          {message && <p className={styles.message}>{message}</p>}
        </section>
      )}
    </div>
  );
}
