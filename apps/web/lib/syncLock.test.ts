import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEngineLock } from "./syncLock";

let runsDir = "";
const lockFile = () => path.join(runsDir, ".sync", "engine.lock");
beforeEach(() => {
  runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-lock-"));
});
afterEach(() => {
  fs.rmSync(runsDir, { recursive: true, force: true });
});

describe("engine lock", () => {
  it("the first engine owns it and a second stands by", () => {
    const a = createEngineLock(runsDir);
    const b = createEngineLock(runsDir);
    expect(a.acquire()).toBe("owner");
    expect(b.acquire()).toBe("standby");
    expect(a.stillOwner()).toBe(true);
    expect(b.stillOwner()).toBe(false);
  });

  it("release frees it for the next engine", () => {
    const a = createEngineLock(runsDir);
    a.acquire();
    a.release();
    expect(createEngineLock(runsDir).acquire()).toBe("owner");
  });

  it("takes over a lock whose heartbeat went stale, exactly one racer winning", () => {
    let t = 1_000_000;
    const now = () => t;
    const dead = createEngineLock(runsDir, { now, pid: 111 });
    expect(dead.acquire()).toBe("owner");
    t += 61_000; // past the 60 s staleness window
    const a = createEngineLock(runsDir, { now });
    const b = createEngineLock(runsDir, { now });
    const results = [a.acquire(), b.acquire()];
    expect(results.filter((r) => r === "owner")).toHaveLength(1);
    expect(dead.stillOwner()).toBe(false); // the old owner sees its nonce is gone before installing
  });

  it("a fresh heartbeat keeps a standby engine out", () => {
    let t = 1_000_000;
    const now = () => t;
    const a = createEngineLock(runsDir, { now });
    a.acquire();
    t += 45_000;
    expect(a.heartbeat()).toBe(true);
    t += 45_000; // 90 s after acquire but only 45 s after the beat
    expect(createEngineLock(runsDir, { now }).acquire()).toBe("standby");
  });

  it("heartbeat reports a lost lock without rewriting it", () => {
    const a = createEngineLock(runsDir);
    a.acquire();
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: 1, nonce: "someone-else", heartbeat_iso: new Date().toISOString() }));
    expect(a.heartbeat()).toBe(false);
    expect(JSON.parse(fs.readFileSync(lockFile(), "utf8")).nonce).toBe("someone-else");
  });

  it("recovers from an unreadable lock once it is old", () => {
    let t = Date.now();
    fs.mkdirSync(path.dirname(lockFile()), { recursive: true });
    fs.writeFileSync(lockFile(), "{not json");
    t += 120_000;
    expect(createEngineLock(runsDir, { now: () => t }).acquire()).toBe("owner");
  });
});
