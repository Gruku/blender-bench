// User intent: talk to a runner's LAN TLS listener trusting ONLY the certificate the hub vouched for
// (sha256 pin), with no CA or hostname trust, so a self-signed runner cert is safe to use and a
// stranger on the LAN can neither read the sync ticket nor serve us files.
import { createHash } from "node:crypto";
import https from "node:https";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";

export type LanTarget = { host: string; port: number; certSha256: string };
/** Fetch over the pinned LAN channel. `path` starts with "/". Injected in tests. */
export type LanFetch = (
  target: LanTarget,
  path: string,
  init: {
    headers: Record<string, string>;
    signal?: AbortSignal;
    idleMs?: number;
    /** Default GET. PUT (seeding uploads) sends `body`, streamed; the caller sets content-length. */
    method?: "GET" | "PUT";
    body?: Readable | Buffer;
  },
) => Promise<Response>;

export class PinMismatchError extends Error {
  constructor(host: string) {
    super(`LAN certificate at ${host} does not match the pinned sha256`);
    this.name = "PinMismatchError";
  }
}

const normalizeSha = (value: string) => value.replace(/[^0-9a-f]/gi, "").toLowerCase();

/** Open a TLS socket that has already been verified against the pin; the ticket is sent only after. */
function connectPinned(target: LanTarget, signal?: AbortSignal): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: target.host,
      port: target.port,
      // Identity comes from the pin below, never from a CA chain or the hostname.
      rejectUnauthorized: false,
      servername: "",
      ALPNProtocols: ["http/1.1"],
    });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("close", () => signal?.removeEventListener("abort", onAbort));
    socket.once("error", fail);
    socket.once("secureConnect", () => {
      const raw = socket.getPeerCertificate(false)?.raw;
      const actual = raw ? createHash("sha256").update(raw).digest("hex") : "";
      if (!actual || actual !== normalizeSha(target.certSha256)) return fail(new PinMismatchError(target.host));
      socket.removeListener("error", fail);
      resolve(socket);
    });
  });
}

/** A runner that sleeps or drops Wi-Fi mid-file sends no RST; without this a transfer hangs forever. */
export const LAN_IDLE_MS = 30_000;

export const pinnedLanFetch: LanFetch = async (target, requestPath, init) => {
  const socket = await connectPinned(target, init.signal);
  socket.setTimeout(init.idleMs ?? LAN_IDLE_MS, () => socket.destroy(new Error("LAN idle timeout")));
  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      {
        host: target.host,
        port: target.port,
        path: requestPath,
        method: init.method ?? "GET",
        headers: init.headers,
        // No agent: with createConnection and no agent node uses OUR pre-verified socket as is
        // (an agent would open its own connection and re-apply CA verification).
        createConnection: () => socket,
      },
      (res) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
          else if (value !== undefined) headers.set(name, value);
        }
        const status = res.statusCode ?? 502;
        // 204/304 and friends must not carry a body in a Response.
        const body = status === 204 || status === 205 || status === 304 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        resolve(new Response(body, { status, headers }));
      },
    );
    req.once("error", (error) => {
      socket.destroy();
      reject(error);
    });
    const onAbort = () => req.destroy(new Error("aborted"));
    init.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("close", () => init.signal?.removeEventListener("abort", onAbort));
    const body = init.body;
    if (body && !Buffer.isBuffer(body)) {
      pipeline(body, req).catch((error) => {
        socket.destroy();
        reject(error instanceof Error ? error : new Error("upload failed"));
      });
    } else {
      req.end(body);
    }
  });
};
