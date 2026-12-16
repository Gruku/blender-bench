// Local production HTTP check, not a simulated browser or a VPS capacity claim.
// Usage: node scripts/load-check.mjs http://127.0.0.1:3117 2000 25
const base = new URL(process.argv[2] || "http://127.0.0.1:3117");
if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) throw Error("Local targets only");
const count = Number(process.argv[3] || 2000);
const concurrency = Number(process.argv[4] || 25);
if (!Number.isInteger(count) || count < 1 || count > 2000 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100) throw Error("Use 1..2000 requests and 1..100 workers");
const paths = ["/", "/vote", "/leaderboard", "/gallery"];
const times = [];
const statuses = {};
let next = 0;
let bytes = 0;
const start = performance.now();
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < count) {
    const index = next++;
    const at = performance.now();
    try {
      const response = await fetch(new URL(paths[index % paths.length], base), { signal: AbortSignal.timeout(30_000), redirect: "manual" });
      const body = await response.arrayBuffer();
      bytes += body.byteLength;
      statuses[response.status] = (statuses[response.status] || 0) + 1;
    } catch { statuses.error = (statuses.error || 0) + 1; }
    times.push(performance.now() - at);
  }
}));
const seconds = (performance.now() - start) / 1000;
times.sort((a, b) => a - b);
console.log(JSON.stringify({ count, concurrency, seconds: +seconds.toFixed(2), requestsPerSecond: +(count / seconds).toFixed(1), p50ms: +times[Math.floor(times.length * .5)].toFixed(1), p95ms: +times[Math.floor(times.length * .95)].toFixed(1), maxMs: +times.at(-1).toFixed(1), statuses, responseMB: +(bytes / 1e6).toFixed(1), scope: "HTML only; local machine; no browser asset/3D/GPU or VPS bandwidth simulation" }, null, 2));
