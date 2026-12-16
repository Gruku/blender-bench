import "server-only";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import { dataDir, listVotes } from "./votesData";

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PUBLIC_PATH = /^\/(?:$|(?:leaderboard|gallery|sandbox|tasks|vote|runs|about|methodology|compare)(?:\/[\w.~-]{1,200})?$)/;
// A landing's utm_source/utm_campaign ("reddit/r-openai"), so posts that share a
// referrer host (every subreddit is reddit.com) can still be told apart.
const CAMPAIGN = /^[a-z0-9][a-z0-9._-]{0,39}(?:\/[a-z0-9][a-z0-9._-]{0,39})?$/;
export type VisitEvent = { id: string; visit: string; page: string; referrer: string; landing: boolean; campaign: string | null };
type StoredEvent = Omit<VisitEvent, "id" | "campaign"> & { ts: string; campaign?: string };

export function adminAuthorized(header: string | null): boolean {
  const secret = process.env.BENCH_ADMIN_TOKEN;
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseVisit(value: unknown, origin: string): VisitEvent | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !UUID.test(v.id) || typeof v.visit !== "string" || !UUID.test(v.visit) ||
      typeof v.page !== "string" || !PUBLIC_PATH.test(v.page) || typeof v.landing !== "boolean") return null;
  let referrer = "Direct / unknown";
  if (typeof v.referrer === "string" && v.referrer.length <= 253 && v.referrer) {
    try {
      const url = new URL(`https://${v.referrer}`);
      if (url.hostname !== v.referrer || url.port || url.username || url.password) return null;
      referrer = url.hostname === new URL(origin).hostname ? "Internal" : url.hostname;
    } catch { return null; }
  }
  // An unrecognised campaign tag drops the tag, not the page view.
  const campaign = v.landing && typeof v.campaign === "string" && CAMPAIGN.test(v.campaign) ? v.campaign : null;
  return { id: v.id, visit: v.visit, page: v.page, referrer, landing: v.landing, campaign };
}

type Writer = { tail: Promise<void>; pending: number; seen: Map<string, number>; cleaned: string };
const writers = ((globalThis as Record<string, unknown>).__benchAnalyticsWriters ??= new Map<string, Writer>()) as Map<string, Writer>;

/** Single-process deployment: serialized async appends avoid interleaving and
 * backpressure bounds memory. A 204 is returned only after the append succeeds. */
export async function recordVisit(event: VisitEvent, root = dataDir(), now = Date.now()): Promise<boolean> {
  const dir = path.join(root, "analytics");
  let state = writers.get(dir);
  if (!state) {
    state = { tail: Promise.resolve(), pending: 0, seen: new Map(), cleaned: "" };
    writers.set(dir, state);
  }
  if (state.seen.has(event.id)) return true;
  if (state.pending >= 256) return false;
  for (const [id, ts] of state.seen) {
    if (now - ts < 600_000 && state.seen.size < 20_000) break;
    state.seen.delete(id);
  }
  const date = new Date(now).toISOString().slice(0, 10);
  const secret = process.env.BENCH_ADMIN_TOKEN;
  if (!secret || secret.length < 32) return false;
  const row: StoredEvent = {
    ts: new Date(now).toISOString(), page: event.page, referrer: event.referrer, landing: event.landing,
    ...(event.campaign ? { campaign: event.campaign } : {}),
    visit: createHmac("sha256", secret).update(`${date}:${event.visit}`).digest("hex").slice(0, 32),
  };
  state.seen.set(event.id, now);
  state.pending++;
  const writer = state;
  const operation = writer.tail.then(async () => {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.appendFile(path.join(dir, `${date}.jsonl`), JSON.stringify(row) + "\n", "utf8");
    if (writer.cleaned !== date) {
      writer.cleaned = date;
      const cutoff = new Date(now - 89 * DAY).toISOString().slice(0, 10);
      for (const file of await fsp.readdir(dir)) {
        if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file) && file.slice(0, 10) < cutoff) {
          await fsp.unlink(path.join(dir, file));
        }
      }
    }
  });
  writer.tail = operation.catch(() => {});
  try { await operation; return true; }
  catch { writer.seen.delete(event.id); throw new Error("Analytics write failed"); }
  finally { writer.pending--; }
}

export async function readAnalytics(days = 30, root = dataDir(), now = Date.now()) {
  const daily: { date: string; views: number; visits: number }[] = [];
  const pages = new Map<string, number>();
  const referrers = new Map<string, number>();
  const campaigns = new Map<string, number>();
  for (let offset = days - 1; offset >= 0; offset--) {
    const date = new Date(now - offset * DAY).toISOString().slice(0, 10);
    const row = { date, views: 0, visits: 0 };
    const visits = new Set<string>();
    const file = path.join(root, "analytics", `${date}.jsonl`);
    if (fs.existsSync(file)) {
      const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
      for await (const line of lines) {
        let event: StoredEvent;
        try { event = JSON.parse(line); } catch { continue; } // partial trailing write
        if (typeof event.visit !== "string" || typeof event.page !== "string" || !PUBLIC_PATH.test(event.page)) continue;
        row.views++;
        visits.add(event.visit);
        pages.set(event.page, (pages.get(event.page) ?? 0) + 1);
        if (event.landing && typeof event.referrer === "string") referrers.set(event.referrer, (referrers.get(event.referrer) ?? 0) + 1);
        if (event.landing && typeof event.campaign === "string" && CAMPAIGN.test(event.campaign)) campaigns.set(event.campaign, (campaigns.get(event.campaign) ?? 0) + 1);
      }
    }
    row.visits = visits.size;
    daily.push(row);
  }
  const start = daily[0]?.date ?? new Date(now).toISOString().slice(0, 10);
  const end = new Date(now).toISOString().slice(0, 10);
  const votes = listVotes(root);
  const recentVotes = votes.filter(v => typeof v.ts === "string" && v.ts.slice(0, 10) >= start && v.ts.slice(0, 10) <= end);
  const top = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, count]) => ({ name, count }));
  return {
    days, daily, views: daily.reduce((n, d) => n + d.views, 0), visits: daily.reduce((n, d) => n + d.visits, 0),
    pages: top(pages), referrers: top(referrers), campaigns: top(campaigns), votes: recentVotes.length, totalVotes: votes.length,
    votingSessions: new Set(recentVotes.map(v => v.session).filter(Boolean)).size,
  };
}
