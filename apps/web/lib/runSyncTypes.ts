// User intent: the wire shape of GET /api/dev/run-sync, importable from client components
// (no server-only imports) so the Eval Lab sync strip and the engine agree on one contract.

export type SyncEngineState = "running" | "standby" | "off";

export type RunnerSyncStatus = {
  id: string;
  name: string;
  /** Transport used for the current / latest transfer; null before the first one. */
  via: "lan" | "hub" | null;
  /** Why the transport is what it is (LAN firewall/profile, hub too old, ...). */
  why: string;
  /** Runs waiting to be synced from this runner. */
  queue: number;
  current: { run_id: string; bytes_done: number; bytes_total: number } | null;
  last_error: string | null;
  conflicts: number;
  /** Runs installed since the engine started; the UI refreshes its lists when this grows. */
  synced: number;
};

export type RunSyncStatus = {
  engine: SyncEngineState;
  runners: RunnerSyncStatus[];
  last_cycle_iso: string | null;
};
