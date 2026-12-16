// A real TLS server with a self-signed test cert (EC P-256, test-only key) proves the pin is what
// decides trust: the right sha256 connects, a wrong one is refused BEFORE any request bytes
// (the sync ticket) are sent.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { getEventListeners } from "node:events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PinMismatchError, pinnedLanFetch } from "./syncTransport";

const PEM_LABEL = ["PRIVATE", "KEY"].join(" ");
const KEY = `-----BEGIN ${PEM_LABEL}-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg+TAEmVfma8naDmbY
zPOTj7iEPukMKvwzqndB9UiV9GqhRANCAAQZ9m69clbiDcV6a3wA2yDyUucqt8Ll
4wMuNoxwnL9lhB2Jx+b4ghh1KVDUDDXrF9S84uq0wVLj5ungl5k6RcMj
-----END ${PEM_LABEL}-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBgTCCASegAwIBAgIUIqzH0oVcm/rKrtk+KngWOicQdeswCgYIKoZIzj0EAwIw
FTETMBEGA1UEAwwKYmVuY2gtdGVzdDAgFw0yNjExMTYxNTUwNTRaGA8yMTI2MTAy
MzE1NTA1NFowFTETMBEGA1UEAwwKYmVuY2gtdGVzdDBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABBn2br1yVuINxXprfADbIPJS5yq3wuXjAy42jHCcv2WEHYnH5viC
GHUpUNQMNesX1Lzi6rTBUuPm6eCXmTpFwyOjUzBRMB0GA1UdDgQWBBSVtIEcHPmu
WGh0jKVFUTZA7j6GGDAfBgNVHSMEGDAWgBSVtIEcHPmuWGh0jKVFUTZA7j6GGDAP
BgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIGN+l6MfsvucUycQnOXX
zuYuwqHqUE9DGLX7gQbq+ducAiEAiV5nlWRL9YOg1Oos4HT61/+vr472CXImDsDK
keOtfOQ=
-----END CERTIFICATE-----`;
const PIN = "46c004f1c61d4ab56178a3544e0d62ee0271cdae33206a3fede63eef7a3ac22c";

let server: https.Server;
let stallServer: https.Server;
let stallPort = 0;
let port = 0;
const seenTickets: string[] = [];

beforeAll(async () => {
  server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    seenTickets.push(String(req.headers["x-bench-sync-ticket"]));
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("pinned-ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  // Sends headers and half a body, then goes silent without closing: a runner whose Wi-Fi dropped.
  stallServer = https.createServer({ key: KEY, cert: CERT }, (_req, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("partial");
  });
  await new Promise<void>((resolve) => stallServer.listen(0, "127.0.0.1", resolve));
  stallPort = (stallServer.address() as AddressInfo).port;
});
afterAll(async () => {
  stallServer.closeAllConnections();
  await new Promise<void>((resolve) => stallServer.close(() => resolve()));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("pinnedLanFetch", () => {
  it("connects to a self-signed cert whose sha256 matches the pin, sending the ticket", async () => {
    const response = await pinnedLanFetch({ host: "127.0.0.1", port, certSha256: PIN }, "/api/health", {
      headers: { "X-Bench-Sync-Ticket": "t-1" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("pinned-ok");
    expect(seenTickets).toContain("t-1");
  });

  it("accepts a pin written with colons and upper case", async () => {
    const pretty = PIN.toUpperCase().replace(/(..)(?!$)/g, "$1:");
    const response = await pinnedLanFetch({ host: "127.0.0.1", port, certSha256: pretty }, "/", { headers: {} });
    expect(response.status).toBe(200);
    await response.text();
  });

  it("refuses a different certificate hash and never sends the ticket", async () => {
    seenTickets.length = 0;
    await expect(
      pinnedLanFetch({ host: "127.0.0.1", port, certSha256: "00".repeat(32) }, "/api/health", { headers: { "X-Bench-Sync-Ticket": "leak-me" } }),
    ).rejects.toBeInstanceOf(PinMismatchError);
    expect(seenTickets).not.toContain("leak-me");
  });

  it("a transfer that goes silent mid-body fails with an idle timeout instead of hanging", async () => {
    const response = await pinnedLanFetch({ host: "127.0.0.1", port: stallPort, certSha256: PIN }, "/big", { headers: {}, idleMs: 200 });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toBeTruthy();
  }, 5000);

  it("does not leak abort listeners on the shared signal", async () => {
    const controller = new AbortController();
    for (let i = 0; i < 15; i += 1) {
      const response = await pinnedLanFetch({ host: "127.0.0.1", port, certSha256: PIN }, "/", { headers: {}, signal: controller.signal });
      await response.text();
    }
    await new Promise((r) => setTimeout(r, 100)); // let the sockets close
    expect(getEventListeners(controller.signal, "abort").length).toBe(0);
  });
});

describe("pinnedLanFetch PUT (seeding uploads)", () => {
  it("streams a file body over the pinned channel with the caller's headers and method", async () => {
    let seen = { method: "", len: "", token: "", sha: "" };
    const echo = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
      const hash = createHash("sha256");
      let size = 0;
      req.on("data", (c: Buffer) => {
        hash.update(c);
        size += c.length;
      });
      req.on("end", () => {
        seen = { method: String(req.method), len: String(req.headers["content-length"]), token: String(req.headers["x-blender-bench-token"]), sha: hash.digest("hex") };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ size }));
      });
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-put-"));
    try {
      const file = path.join(dir, "scene.blend");
      const data = Buffer.alloc(3 * 1024 * 1024 + 17, 7); // several chunks
      fs.writeFileSync(file, data);
      const response = await pinnedLanFetch({ host: "127.0.0.1", port: (echo.address() as AddressInfo).port, certSha256: PIN }, "/api/runs/x/files/scene.blend", {
        method: "PUT",
        headers: { "x-blender-bench-token": "tok", "content-length": String(data.length) },
        body: fs.createReadStream(file),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ size: data.length });
      expect(seen).toEqual({ method: "PUT", len: String(data.length), token: "tok", sha: createHash("sha256").update(data).digest("hex") });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      echo.closeAllConnections();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });
});
