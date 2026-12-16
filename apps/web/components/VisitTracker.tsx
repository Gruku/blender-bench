"use client";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

export default function VisitTracker() {
  const page = usePathname();
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (previous.current === page) return;
    previous.current = page;
    if (!page || page.startsWith("/admin") || page.startsWith("/dev") || page.startsWith("/embed/") || navigator.doNotTrack === "1" ||
        (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl) return;
    try {
      const now = Date.now();
      let visit: { id: string; last: number } | null = null;
      try { visit = JSON.parse(sessionStorage.getItem("bench_visit") ?? "null"); } catch { /* new visit */ }
      const landing = !visit || typeof visit.id !== "string" || !Number.isFinite(visit.last) || now - visit.last > 30 * 60_000;
      if (landing) visit = { id: crypto.randomUUID(), last: now };
      visit!.last = now;
      sessionStorage.setItem("bench_visit", JSON.stringify(visit));
      const referrer = document.referrer ? new URL(document.referrer).hostname : "";
      // Campaign tag from the landing URL (e.g. ?utm_source=reddit&utm_campaign=r-openai);
      // the server keeps it only when it matches its strict pattern.
      const params = new URLSearchParams(location.search);
      const campaign = landing
        ? [params.get("utm_source"), params.get("utm_campaign")].filter(Boolean).join("/").toLowerCase().slice(0, 81) || undefined
        : undefined;
      const body = JSON.stringify({ id: crypto.randomUUID(), visit: visit!.id, page, landing, referrer, campaign });
      // Best-effort and independent of rendering/voting; no third-party script.
      void fetch("/api/analytics", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
    } catch { /* Storage-disabled browsers can still use the site normally. */ }
  }, [page]);
  return null;
}
