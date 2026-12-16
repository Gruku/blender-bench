// User intent: exactly one sync engine per runs/ tree, even across several dev servers (worktrees),
// so two engines can never download or swap the same run at once.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SYNC_DIRNAME = ".sync";
const LOCK_NAME = "engine.lock";

type LockBody = { pid: number; nonce: string; heartbeat_iso: string };

export type EngineLock = {
  /** "owner" when this instance now holds the lock; "standby" when another live engine does. */
  acquire(): "owner" | "standby";
  /** Refresh the heartbeat; false (and the lock is not touched) when the nonce is gone. */
  heartbeat(): boolean;
  /** Re-read the lock: true only while it still carries our nonce. Call before every install. */
  stillOwner(): boolean;
  release(): void;
  readonly nonce: string;
};

export const LOCK_STALE_MS = 60_000;
export const LOCK_HEARTBEAT_MS = 15_000;

export function createEngineLock(
  runsDir: string,
  opts: { now?: () => number; pid?: number; staleMs?: number; name?: string } = {},
): EngineLock {
  const now = opts.now ?? Date.now;
  const pid = opts.pid ?? process.pid;
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const dir = path.join(runsDir, SYNC_DIRNAME);
  const lockName = opts.name ?? LOCK_NAME;
  const file = path.join(dir, lockName);
  const nonce = randomUUID();

  const body = (): string => JSON.stringify({ pid, nonce, heartbeat_iso: new Date(now()).toISOString() } satisfies LockBody);

  const read = (): LockBody | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<LockBody>;
      if (typeof parsed.nonce !== "string") return null;
      return { pid: Number(parsed.pid) || 0, nonce: parsed.nonce, heartbeat_iso: String(parsed.heartbeat_iso ?? "") };
    } catch {
      return null;
    }
  };

  const create = (): boolean => {
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, body());
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };

  const isStale = (lock: LockBody | null): boolean => {
    if (lock) {
      const beat = Date.parse(lock.heartbeat_iso);
      return !Number.isFinite(beat) || now() - beat > staleMs;
    }
    // Unreadable/half-written lock: judge by file age so a crashed writer cannot wedge us forever.
    try {
      return now() - fs.statSync(file).mtimeMs > staleMs;
    } catch {
      return true;
    }
  };

  return {
    nonce,
    acquire() {
      fs.mkdirSync(dir, { recursive: true });
      if (create()) return "owner";
      const current = read();
      if (current?.nonce === nonce) return "owner";
      if (!isStale(current)) return "standby";
      // Stale: take it over by renaming to a unique name, then retrying the exclusive create.
      // rename is atomic, so of several racers only one moves the file; the rest see EEXIST/ENOENT.
      const graveyard = path.join(dir, `${lockName}.stale-${nonce}`);
      try {
        fs.renameSync(file, graveyard);
      } catch {
        return "standby";
      }
      fs.rmSync(graveyard, { force: true });
      return create() ? "owner" : "standby";
    },
    heartbeat() {
      if (read()?.nonce !== nonce) return false;
      fs.writeFileSync(file, body());
      return true;
    },
    stillOwner() {
      return read()?.nonce === nonce;
    },
    release() {
      if (read()?.nonce === nonce) fs.rmSync(file, { force: true });
    },
  };
}
