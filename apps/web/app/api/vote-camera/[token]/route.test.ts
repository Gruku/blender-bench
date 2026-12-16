// User intent: the blind camera route resolves an opaque token to a run's camera.json and must never leak the run id or a path, nor serve anything for unknown/expired tokens.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GET } from "./route";
import { mintToken } from "@/lib/voteTokens";

const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const prev = process.env.BENCH_RUNS_DIR;
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "votecam-"));
  fs.mkdirSync(path.join(dir, RUN, "renders"), { recursive: true });
  fs.writeFileSync(path.join(dir, RUN, "renders", "camera.json"), '{"fov_y_deg":40,"source":"model"}');
  fs.mkdirSync(path.join(dir, "nocam__a__b__r1__20260101-000001"), { recursive: true });
  process.env.BENCH_RUNS_DIR = dir;
});
afterAll(() => {
  if (prev === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
});
const call = (token: string) => GET(new Request("http://x"), { params: Promise.resolve({ token }) });
const leaks = async (res: Response) => {
  const text = await res.clone().text();
  const hay = text + JSON.stringify([...res.headers.entries()]);
  return hay.includes(RUN) || hay.includes("anthropic") || hay.includes(dir) || hay.includes("renders");
};

describe("vote-camera route", () => {
  it("serves camera.json for a valid token without leaking run identity", async () => {
    const res = await call(mintToken(RUN));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(await res.clone().text()).fov_y_deg).toBe(40);
    expect(await leaks(res)).toBe(false);
  });

  it("404s unknown and expired tokens with a body that carries nothing", async () => {
    for (const res of [await call("not-a-token"), await call(mintToken(RUN, Date.now() - 25 * 3600 * 1000))]) {
      expect(res.status).toBe(404);
      expect(await leaks(res)).toBe(false);
    }
  });

  it("404s a valid token whose run has no camera.json, without leaking the path", async () => {
    const res = await call(mintToken("nocam__a__b__r1__20260101-000001"));
    expect(res.status).toBe(404);
    expect(await leaks(res)).toBe(false);
  });
});
