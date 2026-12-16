import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeContext, makeWorld, RUN_A, RUN_B, runner, type World } from "./__fixtures__/syncWorld";
import { decideRun, localFingerprint, readRecord, recoverSwaps, RunnerSyncer, writeRecord, type FsOps } from "./runSync";

let base = "";
let runsDir = "";
let world: World;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "bench-runsync-"));
  runsDir = path.join(base, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  world = makeWorld();
  world.files[RUN_A] = { "metrics.json": "{}", "renders/hero.png": "hero-v1" };
  world.fingerprints[RUN_A] = "fp1";
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const syncer = (over: Parameters<typeof makeContext>[2] = {}) => new RunnerSyncer(runner, makeContext(runsDir, world, over));
const read = (id: string, rel: string) => fs.readFileSync(path.join(runsDir, id, ...rel.split("/")), "utf8");
const exists = (...parts: string[]) => fs.existsSync(path.join(runsDir, ...parts));

describe("transport choice", () => {
  it("syncs over the pinned LAN when it is up, never touching the hub for bytes", async () => {
    const s = syncer();
    await s.cycle();
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
    expect(world.calls.lanBulk).toHaveLength(2);
    expect(world.calls.hubBulk).toHaveLength(0);
    expect(s.status().via).toBe("lan");
    expect(s.status().synced).toBe(1);
    expect(exists(".pulling", RUN_A)).toBe(false);
    const record = readRecord(runsDir, RUN_A);
    expect(record).toMatchObject({ runner_id: "arch", remote_fingerprint: "fp1", state: "settled", via: "lan" });
    expect(record?.local_fingerprint).toBe(localFingerprint(path.join(runsDir, RUN_A)));
  });

  it("a certificate pin mismatch falls back to a stream-capable hub and says why", async () => {
    world.lan = "pin";
    const s = syncer();
    await s.cycle();
    expect(world.calls.hubBulk).toHaveLength(2);
    expect(world.calls.lanBulk).toHaveLength(0);
    expect(read(RUN_A, "metrics.json")).toBe("{}");
    expect(s.status().via).toBe("hub");
    expect(s.status().why).toMatch(/certificate/i);
  });

  it("with LAN down and a v1 hub (no stream_upload) it never moves bulk, only lists", async () => {
    world.lan = "down";
    world.streamUpload = undefined;
    const s = syncer();
    await s.cycle();
    expect(world.calls.hubBulk).toHaveLength(0);
    expect(world.calls.lanBulk).toHaveLength(0);
    expect(exists(RUN_A)).toBe(false);
    expect(s.status().why).toMatch(/hub too old for bulk/);
    expect(s.status().queue).toBe(1);
  });

  it("treats stream_upload:false like a v1 hub", async () => {
    world.lan = "down";
    world.streamUpload = false;
    await syncer().cycle();
    expect(world.calls.hubBulk).toHaveLength(0);
  });

  it("a direct (non-hub) console URL may carry bulk", async () => {
    world.lan = "down";
    world.streamUpload = undefined;
    // a direct console has no /hub/r/<id> path, so there is no relay to protect
    const direct = { id: "arch", name: "Direct", connection: { url: "http://192.168.50.20:8765", token: "t", source: "saved" as const } };
    const fetchImpl = world.fetchImpl;
    const rewriting = ((input: RequestInfo | URL, init?: RequestInit) =>
      fetchImpl(String(input).replace("http://192.168.50.20:8765", "https://hub.example/hub/r/arch"), init)) as typeof fetch;
    const s = new RunnerSyncer(direct, makeContext(runsDir, world, { fetchImpl: rewriting }));
    await s.cycle();
    expect(read(RUN_A, "metrics.json")).toBe("{}");
  });

  it("a mid-run LAN failure continues that run through a stream-capable hub", async () => {
    world.lan = "fail-after-first-file";
    const s = syncer();
    await s.cycle();
    expect(world.calls.lanBulk).toHaveLength(1);
    expect(world.calls.hubBulk).toHaveLength(1);
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
    expect(readRecord(runsDir, RUN_A)?.state).toBe("settled");
  });

  it("a mid-run LAN failure against a v1 hub defers the run, keeps staging, and resumes later", async () => {
    world.lan = "fail-after-first-file";
    world.streamUpload = undefined;
    const s = syncer();
    await s.cycle();
    expect(exists(RUN_A)).toBe(false);
    expect(exists(".pulling", RUN_A, "metrics.json")).toBe(true);
    expect(s.status().why).toMatch(/hub too old for bulk/);
    expect(s.status().last_error).toBeNull(); // deferred, not failed

    world.lan = "up";
    s.clearBackoff();
    await s.cycle();
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
    // only the missing file crossed the wire the second time
    expect(world.calls.lanBulk).toHaveLength(2);
  });

  it("a 401 on the LAN re-tickets once and carries on over the LAN", async () => {
    world.lan = "ticket-401-once";
    await syncer().cycle();
    expect(world.calls.tickets).toBe(2);
    expect(world.calls.hubBulk).toHaveLength(0);
    expect(read(RUN_A, "metrics.json")).toBe("{}");
  });

  it("reports the runner's own LAN diagnosis when the LAN is unreachable", async () => {
    world.lan = "down";
    world.health = { lan: { tls_port: 8767, firewall: "missing", profile: "Public" } };
    const s = syncer();
    await s.cycle();
    expect(s.status().why).toMatch(/firewall rule missing/);
  });
});

describe("selection", () => {
  it("never re-downloads a run the operator deleted locally (implicit tombstone)", async () => {
    const s = syncer();
    await s.cycle();
    fs.rmSync(path.join(runsDir, RUN_A), { recursive: true, force: true });
    const before = world.calls.lanBulk.length;
    await s.cycle();
    expect(exists(RUN_A)).toBe(false);
    expect(world.calls.lanBulk.length).toBe(before);
    expect(decideRun(runsDir, "arch", { run_id: RUN_A, fingerprint: "fp1" })).toBe("skip");
  });

  it("waits for a run whose post-step jobs are still pending, then syncs it once", () => {
    // Not present locally and no record: normally an immediate download.
    expect(decideRun(runsDir, "arch", { run_id: RUN_A, fingerprint: "fp1", pending_jobs: 2 })).toBe("pending");
    expect(decideRun(runsDir, "arch", { run_id: RUN_A, fingerprint: "fp1", pending_jobs: 0 })).toBe("download");
    // Older consoles send no pending_jobs: unchanged behaviour.
    expect(decideRun(runsDir, "arch", { run_id: RUN_A, fingerprint: "fp1" })).toBe("download");
  });

  it("skips a run that lives under runs/_archive/", async () => {
    fs.mkdirSync(path.join(runsDir, "_archive", RUN_A), { recursive: true });
    await syncer().cycle();
    expect(world.calls.manifests).toBe(0);
    expect(exists(RUN_A)).toBe(false);
  });

  it("resumes a dir that has files but no metrics.json (interrupted first sync)", async () => {
    fs.mkdirSync(path.join(runsDir, RUN_A, "renders"), { recursive: true });
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "hero.png"), "stale");
    await syncer().cycle();
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
    expect(exists(RUN_A, "metrics.json")).toBe(true);
  });

  it("rejects reserved and malformed run ids from a runner", async () => {
    for (const bad of [".sync", ".pulling", "_archive", "plainname", "a__b/../c", ".hidden__x"]) {
      world.files[bad] = { "metrics.json": "{}" };
    }
    await syncer().cycle();
    expect(world.calls.manifests).toBe(1); // only RUN_A
    expect(exists(".sync", "metrics.json")).toBe(false);
    expect(exists("plainname")).toBe(false);
  });

  it("does not touch a local run that has no sync record (not ours)", async () => {
    fs.mkdirSync(path.join(runsDir, RUN_A), { recursive: true });
    fs.writeFileSync(path.join(runsDir, RUN_A, "metrics.json"), "{local}");
    world.fingerprints[RUN_A] = "fp-new";
    await syncer().cycle();
    expect(read(RUN_A, "metrics.json")).toBe("{local}");
    expect(world.calls.manifests).toBe(0);
  });

  it("leaves a run owned by another runner's record alone", async () => {
    const s = syncer();
    await s.cycle();
    const record = readRecord(runsDir, RUN_A)!;
    writeRecord(runsDir, RUN_A, { ...record, runner_id: "someone-else" });
    world.fingerprints[RUN_A] = "fp2";
    await s.cycle();
    expect(world.calls.manifests).toBe(1);
  });

  it("downloads a run on two runners once (per-run lock across runners)", async () => {
    const claims = new Map<string, string>();
    const a = new RunnerSyncer({ ...runner, id: "arch" }, makeContext(runsDir, world, { claims }));
    const b = new RunnerSyncer({ ...runner, id: "arch2" }, makeContext(runsDir, world, { claims }));
    await Promise.all([a.cycle(), b.cycle()]);
    expect(world.calls.lanBulk).toHaveLength(2);
  });
});

describe("re-sync swap", () => {
  const advance = async (s: RunnerSyncer) => {
    world.files[RUN_A] = { "metrics.json": '{"v":2}', "renders/hero2.png": "hero-v2" };
    world.fingerprints[RUN_A] = "fp2";
    s.clearBackoff();
    await s.cycle();
  };

  it("replaces the whole directory when the remote changed and local did not", async () => {
    const s = syncer();
    await s.cycle();
    await advance(s);
    expect(read(RUN_A, "metrics.json")).toBe('{"v":2}');
    expect(exists(RUN_A, "renders", "hero.png")).toBe(false); // dropped on the runner, gone here too
    expect(read(RUN_A, "renders/hero2.png")).toBe("hero-v2");
    expect(exists(".sync", `old-${RUN_A}`)).toBe(false);
    expect(readRecord(runsDir, RUN_A)).toMatchObject({ remote_fingerprint: "fp2", state: "settled" });
  });

  it("EPERM on the first rename retries, then restores the old copy and marks retry", async () => {
    const s0 = syncer();
    await s0.cycle();
    const runDir = path.join(runsDir, RUN_A);
    let attempts = 0;
    const fsOps: FsOps = {
      rename: (from, to) => {
        if (from === runDir) {
          attempts += 1;
          throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        }
        fs.renameSync(from, to);
      },
    };
    const s = syncer({ fsOps });
    await advance(s);
    expect(attempts).toBe(3);
    expect(read(RUN_A, "metrics.json")).toBe("{}"); // old copy untouched
    expect(readRecord(runsDir, RUN_A)?.state).toBe("retry");
    expect(s.status().last_error).toMatch(/files in use/);
  });

  it("restores the old copy when moving the new one in fails", async () => {
    await syncer().cycle();
    const runDir = path.join(runsDir, RUN_A);
    const fsOps: FsOps = {
      rename: (from, to) => {
        if (to === runDir && from.includes(".pulling")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        fs.renameSync(from, to);
      },
    };
    const s = syncer({ fsOps });
    await advance(s);
    expect(read(RUN_A, "metrics.json")).toBe("{}");
    expect(exists(RUN_A, "renders", "hero.png")).toBe(true);
    expect(readRecord(runsDir, RUN_A)?.state).toBe("retry");
  });

  it("recovers from an interrupted swap on start-up: restore when missing, delete when superseded", () => {
    const old = path.join(runsDir, ".sync", `old-${RUN_A}`);
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "metrics.json"), "{old}");
    expect(recoverSwaps(runsDir)).toEqual([RUN_A]);
    expect(read(RUN_A, "metrics.json")).toBe("{old}");

    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "metrics.json"), "{older}");
    expect(recoverSwaps(runsDir)).toEqual([]);
    expect(read(RUN_A, "metrics.json")).toBe("{old}");
    expect(fs.existsSync(old)).toBe(false);
  });

  it("re-syncs a run whose record says swapping", async () => {
    const s = syncer();
    await s.cycle();
    writeRecord(runsDir, RUN_A, { ...readRecord(runsDir, RUN_A)!, state: "swapping" });
    const before = world.calls.lanBulk.length;
    await s.cycle();
    expect(world.calls.lanBulk.length).toBe(before); // verified identical locally: re-synced without moving bytes
    expect(readRecord(runsDir, RUN_A)?.state).toBe("settled");
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
  });

  it("flags a conflict and never overwrites when both sides changed", async () => {
    const s = syncer();
    await s.cycle();
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "hero.png"), "my local re-render");
    world.fingerprints[RUN_A] = "fp2";
    world.files[RUN_A]["renders/hero.png"] = "hero-v2";
    const before = world.calls.lanBulk.length;
    await s.cycle();
    expect(s.status().conflicts).toBe(1);
    expect(read(RUN_A, "renders/hero.png")).toBe("my local re-render");
    expect(world.calls.lanBulk.length).toBe(before);
  });

  it("local backfill outputs (web GLBs, camera sidecar) are not edits: later runner changes still pull", async () => {
    const s = syncer();
    await s.cycle();
    for (const f of ["scene.web.glb", "scene.proxy.glb", "glb_optimize.json"]) {
      fs.writeFileSync(path.join(runsDir, RUN_A, f), "made on the dev PC");
    }
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "camera.json"), "{}");
    world.fingerprints[RUN_A] = "fp2";
    world.files[RUN_A]["renders/hero.png"] = "hero-v2";
    await s.cycle();
    expect(s.status().conflicts).toBe(0);
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v2");
  });

  it("keeps a local edit made DURING the download instead of swapping it away", async () => {
    const s = syncer();
    await s.cycle();
    world.files[RUN_A] = { "metrics.json": '{"v":2}', "renders/hero.png": "hero-v2" };
    world.fingerprints[RUN_A] = "fp2";
    const inner = world.lanFetch;
    let edited = false;
    const ctx = makeContext(runsDir, world, {
      lanFetch: (async (...args: Parameters<typeof inner>) => {
        if (!edited && args[1].startsWith("/runs/")) {
          edited = true;
          fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "hero.png"), "re-rendered locally");
        }
        return inner(...args);
      }) as typeof inner,
    });
    const racing = new RunnerSyncer(runner, ctx);
    await racing.cycle();
    expect(read(RUN_A, "renders/hero.png")).toBe("re-rendered locally");
    expect(racing.status().conflicts).toBeGreaterThanOrEqual(1);
    expect(exists(".pulling", RUN_A)).toBe(false);
    expect(readRecord(runsDir, RUN_A)?.state).toBe("settled");
    expect(readRecord(runsDir, RUN_A)?.remote_fingerprint).toBe("fp1");
  });

  it("treats a retry record with no local run as deleted, unless an old copy is preserved", async () => {
    await syncer().cycle();
    const record = readRecord(runsDir, RUN_A)!;
    writeRecord(runsDir, RUN_A, { ...record, state: "retry" });
    fs.rmSync(path.join(runsDir, RUN_A), { recursive: true, force: true });
    expect(decideRun(runsDir, "arch", { run_id: RUN_A, fingerprint: "fp1" })).toBe("skip");
    fs.mkdirSync(path.join(runsDir, ".sync", `old-${RUN_A}`), { recursive: true });
    expect(decideRun(runsDir, "arch", { run_id: RUN_A, fingerprint: "fp1" })).toBe("download");
  });

  it("does nothing when neither side changed", async () => {
    const s = syncer();
    await s.cycle();
    const before = world.calls.lanBulk.length;
    await s.cycle();
    expect(world.calls.lanBulk.length).toBe(before);
    expect(s.status().conflicts).toBe(0);
  });
});

describe("resume and verification", () => {
  it("keeps a valid staged file but rejects a truncated one and strays", async () => {
    const staging = path.join(runsDir, ".pulling", RUN_A);
    fs.mkdirSync(path.join(staging, "renders"), { recursive: true });
    fs.writeFileSync(path.join(staging, "metrics.json"), "{}"); // complete
    fs.writeFileSync(path.join(staging, "renders", "hero.png"), "he"); // truncated
    fs.writeFileSync(path.join(staging, "stray.txt"), "junk");
    await syncer().cycle();
    expect(world.calls.lanBulk).toEqual([`${RUN_A}/renders/hero.png`]);
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
    expect(exists(RUN_A, "stray.txt")).toBe(false);
  });

  it("rejects a same-size staged file whose hash is wrong", async () => {
    const staging = path.join(runsDir, ".pulling", RUN_A);
    fs.mkdirSync(path.join(staging, "renders"), { recursive: true });
    fs.writeFileSync(path.join(staging, "renders", "hero.png"), "hero-v9"); // same length, wrong bytes
    await syncer().cycle();
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
  });

  it("records a per-run error on sha256 mismatch and installs nothing", async () => {
    world.tamper[`${RUN_A}/metrics.json`] = "tampered";
    const s = syncer();
    await s.cycle();
    expect(s.status().last_error).toMatch(/sha256 mismatch for metrics.json/);
    expect(exists(RUN_A)).toBe(false);
  });

  it("backs a failed run off instead of hammering it, until SYNC NOW", async () => {
    world.tamper[`${RUN_A}/metrics.json`] = "tampered";
    const s = syncer();
    await s.cycle();
    const manifests = world.calls.manifests;
    await s.cycle();
    expect(world.calls.manifests).toBe(manifests);
    delete world.tamper[`${RUN_A}/metrics.json`];
    s.clearBackoff();
    await s.cycle();
    expect(exists(RUN_A, "metrics.json")).toBe(true);
  });

  it("refuses a manifest over the byte cap before downloading anything (B-001)", async () => {
    const s = syncer({ maxRunBytes: 3 });
    await s.cycle();
    expect(s.status().last_error).toMatch(/too large/);
    expect(world.calls.lanBulk).toHaveLength(0);
  });

  it("refuses a manifest with too many files (B-001)", async () => {
    const s = syncer({ maxRunFiles: 1 });
    await s.cycle();
    expect(s.status().last_error).toMatch(/too many files/);
  });

  it("rejects a manifest path that attempts traversal and still syncs the next run", async () => {
    world.files[RUN_B] = { "../escape.txt": "x", "metrics.json": "{}" };
    const s = syncer();
    await s.cycle();
    expect(s.status().last_error).toMatch(/unsafe file path: \.\.\/escape\.txt/);
    expect(fs.existsSync(path.join(base, "escape.txt"))).toBe(false);
    expect(exists(RUN_A, "metrics.json")).toBe(true);
  });

  it("refuses a manifest that has no metrics.json (not finished)", async () => {
    world.files[RUN_B] = { "renders/hero.png": "x" };
    const s = syncer();
    await s.cycle();
    expect(s.status().last_error).toMatch(/not finished/);
    expect(exists(RUN_B)).toBe(false);
  });

  it("does not install when the engine lost its lock", async () => {
    const s = syncer({ stillOwner: () => false });
    await expect(s.cycle()).rejects.toThrow(/lost its lock/);
    expect(exists(RUN_A)).toBe(false);
  });

  it("an unreachable runner is a status, not an exception", async () => {
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const s = syncer({ fetchImpl: failing });
    await s.cycle();
    expect(s.status().last_error).toBe("offline");
  });
});

describe("splat artifacts", () => {
  it("pulls the viewer contract files and never model.ply or training datasets", async () => {
    world.files[RUN_A]["splat/lod/lod-meta.json"] = "{}";
    world.files[RUN_A]["splat/lod/0_0/meta.json"] = "{}";
    world.files[RUN_A]["splat/lod/0_0/means_l.webp"] = "w";
    world.files[RUN_A]["splat/views.json"] = "{}";
    world.files[RUN_A]["splat/status.json"] = "{}";
    world.files[RUN_A]["splat/train.json"] = "{}";
    world.files[RUN_A]["splat/sky_equirect.png"] = "png";
    world.files[RUN_A]["splat/model.ply"] = "huge";
    world.files[RUN_A]["splat/dataset/images/view_0000.png"] = "img";
    world.files[RUN_A]["splat/dataset/sparse/0/points3D.txt"] = "pts";
    world.files[RUN_A]["splat/lod/stray.ply"] = "huge";
    await syncer().cycle();
    for (const rel of ["lod/lod-meta.json", "lod/0_0/meta.json", "lod/0_0/means_l.webp", "views.json", "status.json", "train.json", "sky_equirect.png"]) {
      expect(exists(RUN_A, "splat", ...rel.split("/")), rel).toBe(true);
    }
    expect(exists(RUN_A, "splat", "model.ply")).toBe(false);
    expect(exists(RUN_A, "splat", "dataset")).toBe(false);
    expect(exists(RUN_A, "splat", "lod", "stray.ply")).toBe(false);
  });
});

describe("incremental re-sync", () => {
  const advance = async (s: RunnerSyncer, add: Record<string, string>) => {
    Object.assign(world.files[RUN_A], add);
    world.fingerprints[RUN_A] = "fp2";
    s.clearBackoff();
    world.calls.lanBulk.length = 0;
    await s.cycle();
  };

  it("transfers only the files that are new or changed, reusing local ones whose sha matches", async () => {
    world.files[RUN_A]["transcript.jsonl"] = "big-transcript";
    const s = syncer();
    await s.cycle();
    await advance(s, { "splat/status.json": "{}", "splat/views.json": "{}" });
    expect(world.calls.lanBulk.sort()).toEqual([`${RUN_A}/splat/status.json`, `${RUN_A}/splat/views.json`]);
    expect(read(RUN_A, "transcript.jsonl")).toBe("big-transcript");
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
    expect(read(RUN_A, "splat/views.json")).toBe("{}");
    expect(exists(".pulling", RUN_A)).toBe(false);
    expect(exists(".sync", `old-${RUN_A}`)).toBe(false);
    expect(readRecord(runsDir, RUN_A)).toMatchObject({ remote_fingerprint: "fp2", state: "settled" });
  });

  it("re-downloads a file whose local bytes differ from the manifest (same size, different sha)", async () => {
    const s = syncer();
    await s.cycle();
    // Same size as the manifest, wrong content. The fingerprint (size + mtime) is re-baselined so decideRun
    // sees an unchanged local copy; only the sha check can notice the difference.
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "hero.png"), "hero-XX");
    writeRecord(runsDir, RUN_A, { ...readRecord(runsDir, RUN_A)!, local_fingerprint: localFingerprint(path.join(runsDir, RUN_A)) });
    await advance(s, { "splat/status.json": "{}" });
    expect(world.calls.lanBulk.sort()).toEqual([`${RUN_A}/renders/hero.png`, `${RUN_A}/splat/status.json`]);
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
  });

  it("still swaps the directory, so files dropped on the runner vanish here too", async () => {
    const s = syncer();
    await s.cycle();
    delete world.files[RUN_A]["renders/hero.png"];
    await advance(s, { "splat/status.json": "{}" });
    expect(exists(RUN_A, "renders", "hero.png")).toBe(false);
    expect(read(RUN_A, "splat/status.json")).toBe("{}");
  });

  it("falls back to copying when a hard link is not possible", async () => {
    const s = syncer();
    await s.cycle();
    const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    });
    try {
      await advance(s, { "splat/status.json": "{}" });
    } finally {
      link.mockRestore();
    }
    expect(read(RUN_A, "renders/hero.png")).toBe("hero-v1");
    expect(world.calls.lanBulk).toEqual([`${RUN_A}/splat/status.json`]);
  });
});

describe("seeded runs", () => {
  const LOCAL_ONLY = "renders/local-only.png";
  const seedLocally = (remoteFp: string | null = "seedfp") => {
    // The dev PC holds the full run; the runner got only scene.blend + metrics.json.
    const dir = path.join(runsDir, RUN_A);
    fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
    fs.writeFileSync(path.join(dir, "metrics.json"), "{}");
    fs.writeFileSync(path.join(dir, "scene.blend"), "blend");
    fs.writeFileSync(path.join(dir, LOCAL_ONLY), "mine");
    world.files[RUN_A] = { "metrics.json": "{}", "scene.blend": "blend" };
    world.fingerprints[RUN_A] = remoteFp ?? "";
    writeRecord(runsDir, RUN_A, {
      runner_id: runner.id,
      remote_fingerprint: remoteFp,
      local_fingerprint: localFingerprint(dir),
      synced_iso: "2026-11-23T00:00:00.000Z",
      via: "lan",
      state: "settled",
      seeded: ["scene.blend", "metrics.json"],
    });
  };

  it("is not pulled back while the runner has nothing new", async () => {
    seedLocally();
    await syncer().cycle();
    expect(world.calls.lanBulk).toEqual([]);
    expect(world.calls.manifests).toBe(0);
    expect(read(RUN_A, LOCAL_ONLY)).toBe("mine");
  });

  it("merges splat outputs in without swapping the directory or deleting local files", async () => {
    seedLocally();
    world.files[RUN_A]["splat/status.json"] = "{}";
    world.files[RUN_A]["splat/views.json"] = "{}";
    world.files[RUN_A]["splat/model.ply"] = "huge";
    world.fingerprints[RUN_A] = "after-splat";
    await syncer().cycle();
    expect(world.calls.lanBulk.sort()).toEqual([`${RUN_A}/splat/status.json`, `${RUN_A}/splat/views.json`]);
    expect(read(RUN_A, LOCAL_ONLY)).toBe("mine"); // a swap would have dropped it
    expect(read(RUN_A, "splat/views.json")).toBe("{}");
    expect(exists(RUN_A, "splat", "model.ply")).toBe(false);
    expect(readRecord(runsDir, RUN_A)).toMatchObject({ remote_fingerprint: "after-splat", state: "settled", seeded: ["scene.blend", "metrics.json"] });
  });

  it("never overwrites a seeded path with the runner's copy and is not a conflict after a local edit", async () => {
    seedLocally();
    fs.writeFileSync(path.join(runsDir, RUN_A, "metrics.json"), '{"curated":true}'); // dev-PC curation
    world.files[RUN_A]["splat/status.json"] = "{}";
    world.fingerprints[RUN_A] = "after-splat";
    const s = syncer();
    await s.cycle();
    expect(read(RUN_A, "metrics.json")).toBe('{"curated":true}');
    expect(read(RUN_A, "splat/status.json")).toBe("{}");
    expect(s.status().conflicts).toBe(0);
    expect(world.calls.lanBulk).toEqual([`${RUN_A}/splat/status.json`]);
  });

  it("a later merge picks up only the newest outputs", async () => {
    seedLocally();
    world.files[RUN_A]["splat/status.json"] = "{}";
    world.fingerprints[RUN_A] = "fp-1";
    const s = syncer();
    await s.cycle();
    world.files[RUN_A]["splat/status.json"] = '{"stage":"done"}';
    world.files[RUN_A]["splat/train.json"] = "{}";
    world.fingerprints[RUN_A] = "fp-2";
    s.clearBackoff();
    world.calls.lanBulk.length = 0;
    await s.cycle();
    expect(world.calls.lanBulk.sort()).toEqual([`${RUN_A}/splat/status.json`, `${RUN_A}/splat/train.json`]);
    expect(read(RUN_A, "splat/status.json")).toBe('{"stage":"done"}');
    expect(read(RUN_A, LOCAL_ONLY)).toBe("mine");
  });
});

describe("frame intermediates", () => {
  it("never pulls per-frame PNGs and ignores them in the local fingerprint", async () => {
    world.files[RUN_A]["renders/anim/frame_0001.png"] = "f";
    world.files[RUN_A]["renders/sweep_floors/frame_0001.png"] = "f";
    world.files[RUN_A]["renders/animation.webm"] = "v";
    await syncer().cycle();
    expect(exists(RUN_A, "renders", "animation.webm")).toBe(true);
    expect(exists(RUN_A, "renders", "anim")).toBe(false);
    expect(exists(RUN_A, "renders", "sweep_floors")).toBe(false);
    const before = localFingerprint(path.join(runsDir, RUN_A));
    fs.mkdirSync(path.join(runsDir, RUN_A, "renders", "anim"), { recursive: true });
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "anim", "frame_0001.png"), "x");
    expect(localFingerprint(path.join(runsDir, RUN_A))).toBe(before);
  });
});
