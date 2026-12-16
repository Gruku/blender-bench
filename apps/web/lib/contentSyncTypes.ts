// User intent: client-safe wire types for the runner fleet strip (content sync + code drift),
// shared by the dev-server engine, its routes and Eval Lab. No server-only imports here.
export type ContentState = "in_sync" | "stale" | "syncing" | "failed" | "offline" | "unknown";
export type ContentDiff = { added: string[]; changed: string[]; removed: string[]; total: number; truncated: boolean };
export type Relation =
  | { kind: "current"; non_code_behind: number }
  | { kind: "behind"; commits: number; areas: string[] }
  | { kind: "ahead"; commits: number }
  | { kind: "diverged"; behind: number; ahead: number; areas: string[] }
  | { kind: "unknown" }
  | { kind: "unknown_revision" };
export type UpdateState = "none" | "pending" | "waiting_idle" | "applying" | "console_down" | "offline" | "unknown";
export type RunnerFleetStatus = {
  id: string;
  name: string;
  online: boolean | null;
  content: {
    state: ContentState;
    local_hash: string;
    remote_hash: string | null;
    files: number | null;
    diff: ContentDiff | null;
    last_sync_iso: string | null;
    last_result: { written: string[]; deleted: string[] } | null;
    last_error: string | null;
    next_retry_iso: string | null;
  };
  code: {
    package_revision: string | null;
    package_dirty: boolean | null;
    relation: Relation;
    agent_version: string | null;
    update: UpdateState;
    queue: { running: number; pending: number } | null;
  };
};
export type FleetStatus = {
  engine: "running" | "standby" | "off";
  engine_why: string | null;
  local: { hash: string; files: number; changed_iso: string | null };
  master: { revision: string | null; cargo_version: string | null };
  hub: {
    package_revision: string | null;
    version: string | null;
    relation: Relation;
    publish_available: boolean;
    cargo_bump_warning: string | null;
    /** Why the hub revision is unknown or possibly stale (latest.json unreachable), else null. */
    latest_error?: string | null;
  } | null;
  runners: RunnerFleetStatus[];
  /** Increases on every successful upload; the UI refreshes Models on change. */
  content_synced_total: number;
};
