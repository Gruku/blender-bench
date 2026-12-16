import "server-only";
import { randomUUID } from "node:crypto";

/**
 * In-memory, single-process token store that hides run ids (which embed the
 * model slug) behind opaque tokens on the blind /vote page. A restart just
 * invalidates the on-screen pair; a reload mints fresh tokens. Not durable by
 * design — nothing here is a security boundary beyond de-blinding the UI.
 */

type Entry = { runId: string; ts: number };
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Anchored on globalThis: Next bundles pages and route handlers as separate
// module instances (notably in dev), so a plain module-level Map minted from
// the /vote page render would be invisible to /api/vote-asset.
const store = ((globalThis as Record<string, unknown>).__benchVoteTokens ??=
  new Map<string, Entry>()) as Map<string, Entry>;

function prune(now: number): void {
  for (const [token, entry] of store) {
    if (now - entry.ts > MAX_AGE_MS) store.delete(token);
  }
}

/** Mint an opaque token for a run id; prunes entries older than 24h. */
export function mintToken(runId: string, now: number = Date.now()): string {
  prune(now);
  const token = randomUUID();
  store.set(token, { runId, ts: now });
  return token;
}

/** Resolve a token to its run id, or null if unknown / expired (>24h). */
export function resolveToken(token: string, now: number = Date.now()): string | null {
  const entry = store.get(token);
  if (!entry) return null;
  if (now - entry.ts > MAX_AGE_MS) {
    store.delete(token);
    return null;
  }
  return entry.runId;
}
