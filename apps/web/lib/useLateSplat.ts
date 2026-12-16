"use client";
// User intent: a run page that is open while its splat job finishes on the runner should say so, but never switch the
// view under the user. This watches the splat route (a HEAD of the LOD entry, which only exists once the finished run
// is synced in) with a gentle backoff and reports the moment it appears; the page then OFFERS the SPLAT view.
import { useEffect, useState } from "react";
import { SPLAT_ENTRY } from "./splatContract";

/** Delays between checks (ms); after the last one the watch gives up (about 10 minutes in all). */
export const LATE_SPLAT_POLL_MS: readonly number[] = [10_000, 20_000, 30_000, 45_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000];

/** Is the splat there yet? Any network or HTTP failure just means "not yet". */
export async function splatIsReady(watchSrc: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${watchSrc.replace(/\/$/, "")}/${SPLAT_ENTRY}`, { method: "HEAD", cache: "no-store" });
    return res.ok;
  } catch {
    return false;
  }
}

/** True once `watchSrc` has a splat. Null/undefined watchSrc watches nothing. Paused while the tab is hidden. */
export function useLateSplat(watchSrc: string | null | undefined): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(false);
    if (!watchSrc) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const step = (i: number) => {
      if (stopped || i >= LATE_SPLAT_POLL_MS.length) return;
      timer = setTimeout(async () => {
        if (stopped) return;
        if (typeof document !== "undefined" && document.hidden) return step(i); // wait without spending an attempt
        if (await splatIsReady(watchSrc)) {
          if (!stopped) setReady(true);
          return;
        }
        step(i + 1);
      }, LATE_SPLAT_POLL_MS[i]);
    };
    step(0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [watchSrc]);
  return ready;
}
