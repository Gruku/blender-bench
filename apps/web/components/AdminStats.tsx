"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import type { readAnalytics } from "@/lib/analytics";
import styles from "./AdminStats.module.css";
type Stats = Awaited<ReturnType<typeof readAnalytics>>;

export default function AdminStats() {
  const [token, setToken] = useState("");
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function refresh(event?: FormEvent) {
    event?.preventDefault(); setBusy(true); setError("");
    try {
      const res = await fetch("/api/admin/stats", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
      if (!res.ok) { if (res.status === 401) setStats(null); throw new Error(res.status === 401 ? "The admin token was not accepted." : "Statistics are temporarily unavailable."); }
      setStats(await res.json());
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load statistics."); }
    finally { setBusy(false); }
  }
  return <main className={styles.page}>
    <Link href="/">← Back to the bench</Link>
    <h1>Admin statistics</h1>
    <p>Traffic and voting activity · Last 30 days · UTC</p>
    {!stats ? <form className={styles.login} onSubmit={refresh}>
      <label htmlFor="admin-token">Admin token</label>
      <input id="admin-token" type="password" value={token} onChange={e => setToken(e.target.value)} autoComplete="off" required />
      <button className="bl-btn" disabled={busy}>{busy ? "Loading…" : "View statistics"}</button>
      <small>Your token stays in this tab’s memory and is cleared when you leave or reload.</small>
    </form> : <>
      <div className={styles.actions}><button className="bl-btn" disabled={busy} onClick={() => void refresh()}>{busy ? "Refreshing…" : "Refresh"}</button><button className="bl-btn" onClick={() => { setToken(""); setStats(null); }}>Lock dashboard</button></div>
      <div className={styles.tiles}>{[
        ["Page views", stats.views], ["Visits (approx.)", stats.visits], ["Votes", stats.votes], ["Voting sessions", stats.votingSessions],
      ].map(([label, value]) => <section key={label}><strong>{Number(value).toLocaleString()}</strong><span>{label}</span></section>)}</div>
      {stats.views === 0 && <p className={styles.notice}>No page views recorded yet. Tracking begins after this version is deployed and configured. Earlier visits cannot be reconstructed.</p>}
      <section className={styles.panel}><h2>Daily traffic</h2><div className={styles.chart} role="img" aria-label="Daily page views for the last 30 days; exact counts in the table below">{stats.daily.map(d => <div key={d.date} title={`${d.date}: ${d.views} views, ${d.visits} visits`} style={{ height: `${Math.max(2, d.views / Math.max(1, ...stats.daily.map(x => x.views)) * 100)}%` }} />)}</div>
        <details><summary>Daily counts</summary><table><thead><tr><th>Date (UTC)</th><th>Views</th><th>Visits</th></tr></thead><tbody>{stats.daily.slice().reverse().map(d => <tr key={d.date}><td>{d.date}</td><td>{d.views}</td><td>{d.visits}</td></tr>)}</tbody></table></details>
      </section>
      <div className={styles.columns}>{[["Popular pages", stats.pages], ["Visit sources", stats.referrers], ["Campaigns", stats.campaigns]].map(([title, items]) => <section className={styles.panel} key={title as string}><h2>{title as string}</h2><table><thead><tr><th>{title === "Popular pages" ? "Page" : title === "Campaigns" ? "utm source/campaign" : "Referrer"}</th><th>Count</th></tr></thead><tbody>{(items as Stats["pages"]).map(item => <tr key={item.name}><td>{item.name}</td><td>{item.count.toLocaleString()}</td></tr>)}</tbody></table>{!(items as Stats["pages"]).length && <p>No activity yet.</p>}</section>)}</div>
      <p>{stats.totalVotes.toLocaleString()} votes recorded across all time.</p>
      <p className={styles.notes}>Visits are browser-tab sessions, restarted after 30 minutes of navigation inactivity and counted separately each UTC day. They are not unique people. Voting sessions use the existing voting cookie and are a separate measure. Sources count visit landings. Known bots, admin pages and browsers requesting no tracking are excluded; blockers and missing referrers make these estimates. Refreshes may take up to 15 seconds to appear.</p>
    </>}
    {error && <p role="alert">{error}</p>}
  </main>;
}
