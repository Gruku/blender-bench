// User intent: prove seeding uploads only what a splat job needs, resumes per file, refuses unsafe cases
// (no LAN, other home, a different finished copy) and leaves a settled record so the run is never pulled back.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeContext, makeWorld, RUN_A, runner, sha, type World } from "./__fixtures__/syncWorld";
import { readRecord, RunnerSyncer, writeRecord } from "./runSync";
import { seedOrder, seedRun, SeedRefusedError, type SeedProgress } from "./runSeed";

let base = "";
let runsDir = "";
let world: World;

const BLEND = "BLENDER-SCENE-BYTES";
const METRICS = '{"status":"ok","task":"cube"}';

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "bench-runseed-"));
  runsDir = path.join(base, "runs");
  const dir = path.join(runsDir, RUN_A);
  fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
  fs.writeFileSync(path.join(dir, "scene.blend"), BLEND);
  fs.writeFileSync(path.join(dir, "metrics.json"), METRICS);
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), "huge transcript");
  fs.writeFileSync(path.join(dir, "scene.preview.glb"), "glb");
  fs.writeFileSync(path.join(dir, "renders", "hero.png"), "png");
  world = makeWorld();
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const deps = () => makeContext(runsDir, world);

describe("seedRun", () => {
  it("uploads only scene.blend and metrics.json, metrics.json last, and records a settled seed", async () => {
    const seen: SeedProgress[] = [];
    const result = await seedRun(runner, RUN_A, deps(), (p) => seen.push(p));
    expect(world.calls.puts).toEqual([`${RUN_A}/scene.blend`, `${RUN_A}/metrics.json`]);
    expect(result).toMatchObject({ status: "seeded", uploaded: ["scene.blend", "metrics.json"], skipped: [] });
    expect(world.files[RUN_A]).toEqual({ "scene.blend": BLEND, "metrics.json": METRICS });
    expect(readRecord(runsDir, RUN_A)).toMatchObject({
      runner_id: runner.id,
      state: "settled",
      seeded: ["scene.blend", "metrics.json"],
      remote_fingerprint: "seedfp-2",
    });
    const total = BLEND.length + METRICS.length;
    expect(seen.at(-1)).toMatchObject({ phase: "recording", bytes_done: total, bytes_total: total });
    expect(seen.some((p) => p.phase === "uploading" && p.file === "scene.blend")).toBe(true);
    expect(world.calls.hubBulk).toEqual([]);
  });

  it("still sends every byte when the connection takes a while to open (the real LAN handshake)", async () => {
    const ctx = deps();
    const direct = ctx.lanFetch;
    ctx.lanFetch = async (target, requestPath, init) => {
      if (init.method === "PUT") await new Promise((resolve) => setTimeout(resolve, 60));
      return direct(target, requestPath, init);
    };
    await seedRun(runner, RUN_A, ctx);
    expect(world.files[RUN_A]).toEqual({ "scene.blend": BLEND, "metrics.json": METRICS });
  });

  it("sends the optional capture_result.json (the runner's blank-hero check reads it) only when it exists", async () => {
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "capture_result.json"), '{"hero_stats":{}}');
    const result = await seedRun(runner, RUN_A, deps());
    expect(world.calls.puts).toEqual([`${RUN_A}/scene.blend`, `${RUN_A}/renders/capture_result.json`, `${RUN_A}/metrics.json`]);
    expect(result.uploaded).toEqual(["scene.blend", "renders/capture_result.json", "metrics.json"]);
    expect(readRecord(runsDir, RUN_A)?.seeded).toEqual(["scene.blend", "renders/capture_result.json", "metrics.json"]);
  });

  it("against a hub-type connection: asks the hub for a run-scoped seed ticket and never sends a token on the LAN", async () => {
    expect(runner.connection.url).toContain("/hub/r/"); // Renderbox is registered through the hub; the token is the hub operator token
    await seedRun(runner, RUN_A, deps());
    expect(world.calls.seedTickets).toBe(1);
    expect(world.calls.hubTicketAuth).toEqual(["op"]); // the operator token goes to the hub only
    expect(world.calls.lanTokenLeaks).toEqual([]);
    expect([...world.seedTickets.values()].map((t) => t.run_id)).toEqual([RUN_A]);
    expect(world.calls.hubBulk).toEqual([]);
    expect(world.calls.puts).toHaveLength(2);
  });

  it("refreshes a seed ticket that is about to expire instead of using a stale one", async () => {
    world.seedTicketTtlMs = 30_000; // inside the 60 s refresh margin: every call gets a fresh ticket
    await seedRun(runner, RUN_A, deps());
    expect(world.calls.seedTickets).toBeGreaterThanOrEqual(3); // seed-state + two PUTs
    expect(world.calls.puts).toHaveLength(2);
  });

  it("an expired seed ticket is refused by the runner and the seed fails cleanly", async () => {
    world.seedTicketTtlMs = -1;
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/seed-state failed \(401\)/);
    expect(world.calls.puts).toEqual([]);
  });

  it("refuses with a clear reason when the runner will not issue a seed ticket (old package)", async () => {
    world.seedTicketStatus = 400;
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/would not issue a seed ticket.*package up to date/);
    expect(world.calls.puts).toEqual([]);
  });

  it("is idempotent: a second call sends nothing and keeps the record", async () => {
    await seedRun(runner, RUN_A, deps());
    const record = readRecord(runsDir, RUN_A);
    world.calls.puts.length = 0;
    const again = await seedRun(runner, RUN_A, deps());
    expect(again).toMatchObject({ status: "already-there", uploaded: [], skipped: ["scene.blend", "metrics.json"] });
    expect(world.calls.puts).toEqual([]);
    expect(readRecord(runsDir, RUN_A)).toEqual(record);
  });

  it("resumes per file after an interrupted seed (scene.blend there, metrics.json missing)", async () => {
    world.files[RUN_A] = { "scene.blend": BLEND };
    const result = await seedRun(runner, RUN_A, deps());
    expect(world.calls.puts).toEqual([`${RUN_A}/metrics.json`]);
    expect(result).toMatchObject({ uploaded: ["metrics.json"], skipped: ["scene.blend"] });
  });

  it("re-sends a runner copy whose bytes differ while the run is still unfinished", async () => {
    world.files[RUN_A] = { "scene.blend": "TRUNCATED" };
    await seedRun(runner, RUN_A, deps());
    expect(world.files[RUN_A]["scene.blend"]).toBe(BLEND);
  });

  it("retries a corrupted transfer once, but never a refusal", async () => {
    world.putFail["scene.blend"] = 500;
    await seedRun(runner, RUN_A, deps());
    expect(world.calls.puts.filter((p) => p.endsWith("scene.blend"))).toHaveLength(2);
    world.files = {};
    world.putFail["scene.blend"] = 409;
    await expect(seedRun(runner, RUN_A, deps())).rejects.toBeInstanceOf(SeedRefusedError);
    expect(world.calls.puts.filter((p) => p.endsWith("scene.blend"))).toHaveLength(3);
  });

  it("refuses a different finished copy on the runner instead of overwriting it", async () => {
    world.files[RUN_A] = { "scene.blend": "OTHER", "metrics.json": "{}" };
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/different finished copy/);
    expect(world.calls.puts).toEqual([]);
  });

  it("a finished runner copy only has to match the required inputs: a missing or different capture_result.json is left alone", async () => {
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "capture_result.json"), '{"hero_stats":{}}');
    world.files[RUN_A] = { "scene.blend": BLEND, "metrics.json": METRICS };
    const missing = await seedRun(runner, RUN_A, deps());
    expect(missing).toMatchObject({ status: "already-there", uploaded: [] });
    world.files[RUN_A]["renders/capture_result.json"] = '{"hero_stats":{"other":1}}';
    const different = await seedRun(runner, RUN_A, deps());
    expect(different).toMatchObject({ status: "already-there", uploaded: [] });
    expect(world.calls.puts).toEqual([]);
    expect(world.files[RUN_A]["renders/capture_result.json"]).toBe('{"hero_stats":{"other":1}}');
  });

  it("still refuses a finished runner copy whose required input differs, even when only the optional file matches", async () => {
    fs.writeFileSync(path.join(runsDir, RUN_A, "renders", "capture_result.json"), "{}");
    world.files[RUN_A] = { "scene.blend": "OTHER", "metrics.json": METRICS, "renders/capture_result.json": "{}" };
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/different finished copy/);
  });

  it("counts ticket expiry from receipt using the runner's ttl, so a skewed runner clock neither expires nor extends it", async () => {
    world.seedTicketClockSkewMs = -3_600_000; // runner clock an hour behind: expires_iso is long past, ttl_s is 600
    await seedRun(runner, RUN_A, deps());
    expect(world.calls.seedTickets).toBe(1);
    expect(world.calls.puts).toHaveLength(2);
  });

  it("on a 401 from seed-state fetches a fresh ticket and retries once", async () => {
    world.seedReject401After = 0;
    const result = await seedRun(runner, RUN_A, deps());
    expect(result.status).toBe("seeded");
    expect(world.calls.seedTickets).toBe(2);
    expect(world.calls.seedStates).toBe(1);
  });

  it("on a 401 during an upload fetches a fresh ticket and resends that file once", async () => {
    world.seedReject401After = 1; // seed-state passes, the first PUT is refused
    const result = await seedRun(runner, RUN_A, deps());
    expect(result.uploaded).toEqual(["scene.blend", "metrics.json"]);
    expect(world.calls.seedTickets).toBe(2);
  });

  it("gives up after the single 401 retry instead of looping", async () => {
    world.seedTicketTtlMs = -1; // every ticket is dead on arrival
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/401/);
    expect(world.calls.seedTickets).toBe(2);
    expect(world.calls.puts).toEqual([]);
  });

  it("says 'seed needs LAN' and sends nothing when the LAN is down (hub bodies are buffered)", async () => {
    world.lan = "down";
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/seed needs LAN: LAN unreachable/);
    expect(world.calls.puts).toEqual([]);
    expect(readRecord(runsDir, RUN_A)).toBeNull();
  });

  it("refuses a run that belongs to another runner, one missing scene.blend, and a bad id", async () => {
    writeRecord(runsDir, RUN_A, { runner_id: "someone-else", remote_fingerprint: "x", local_fingerprint: "y", synced_iso: "", via: "lan", state: "settled" });
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/belongs to runner someone-else/);
    fs.rmSync(path.join(runsDir, ".sync"), { recursive: true });
    fs.rmSync(path.join(runsDir, RUN_A, "scene.blend"));
    await expect(seedRun(runner, RUN_A, deps())).rejects.toThrow(/no scene.blend locally/);
    await expect(seedRun(runner, "../evil", deps())).rejects.toThrow(/unsafe run id/);
    expect(world.calls.puts).toEqual([]);
  });

  it("does not rewrite the record of a run that was synced from this runner", async () => {
    writeRecord(runsDir, RUN_A, { runner_id: runner.id, remote_fingerprint: "fp9", local_fingerprint: "l9", synced_iso: "t", via: "lan", state: "settled" });
    world.files[RUN_A] = { "scene.blend": BLEND, "metrics.json": METRICS, "renders/hero.png": "png" };
    const result = await seedRun(runner, RUN_A, deps());
    expect(result.status).toBe("already-there");
    expect(readRecord(runsDir, RUN_A)).toMatchObject({ remote_fingerprint: "fp9", local_fingerprint: "l9" });
    expect(readRecord(runsDir, RUN_A)?.seeded).toBeUndefined();
  });

  it("orders metrics.json last whatever the caller passes", () => {
    expect(seedOrder(["metrics.json", "scene.blend", "extra.bin"])).toEqual(["scene.blend", "extra.bin", "metrics.json"]);
  });

  it("a seeded run is then left alone by run sync until the runner produces something", async () => {
    await seedRun(runner, RUN_A, deps());
    const syncer = new RunnerSyncer(runner, deps());
    await syncer.cycle();
    expect(world.calls.manifests).toBe(0);
    expect(fs.existsSync(path.join(runsDir, RUN_A, "renders", "hero.png"))).toBe(true);
    // the splat job writes its outputs on the runner
    world.files[RUN_A]["splat/status.json"] = "{}";
    world.fingerprints[RUN_A] = "after-splat";
    await syncer.cycle();
    expect(world.calls.lanBulk).toEqual([`${RUN_A}/splat/status.json`]);
    expect(fs.readFileSync(path.join(runsDir, RUN_A, "transcript.jsonl"), "utf8")).toBe("huge transcript");
    expect(sha(fs.readFileSync(path.join(runsDir, RUN_A, "scene.blend")))).toBe(sha(BLEND));
  });
});
