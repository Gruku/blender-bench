"use client";
// User intent: a view choice applies only to the run (or pair, or compare set) the person is looking at. Every new subject
// opens on AUTO; nothing is remembered across runs. The URL's ?view= (run page, compare) is per page and still honoured.
import { useCallback, useEffect, useRef, useState } from "react";
import { clearLegacyStoredView, resolveViewChoice, type ViewChoice } from "./autoView";

export function useViewChoice({ initial = "auto", syncUrl, resetKey = "" }: { initial?: ViewChoice; syncUrl: boolean; resetKey?: string }): [ViewChoice, (c: ViewChoice) => void, boolean] {
  const [choice, setChoice] = useState<ViewChoice>(initial);
  // False until the URL has been read; the 3D viewer must not mount before that,
  // or an explicit "2d" would still pay for (and keep mounted) a viewer it never wanted.
  const [resolved, setResolved] = useState(false);
  // A new subject (vote pair, another run, another compare set) goes back to AUTO in the same render, so a clicked tile never
  // shows even one frame on the next subject.
  const [subject, setSubject] = useState(resetKey);
  if (subject !== resetKey) {
    setSubject(resetKey);
    setChoice("auto");
  }
  // Resolved after mount so SSR and first client render agree; ?view= beats AUTO.
  useEffect(() => {
    clearLegacyStoredView();
    const param = syncUrl ? new URLSearchParams(window.location.search).get("view") : null;
    setChoice(resolveViewChoice(param));
    setResolved(true);
  }, [syncUrl]);
  // The old subject's ?view= must not follow the person to the new one.
  const firstKey = useRef(resetKey);
  useEffect(() => {
    if (!syncUrl || firstKey.current === resetKey) return;
    firstKey.current = resetKey;
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has("view")) return;
      url.searchParams.delete("view");
      window.history.replaceState(window.history.state, "", url);
    } catch {
      /* non-critical */
    }
  }, [syncUrl, resetKey]);
  const set = useCallback(
    (c: ViewChoice) => {
      setChoice(c);
      if (syncUrl) {
        try {
          const url = new URL(window.location.href);
          url.searchParams.set("view", c);
          window.history.replaceState(window.history.state, "", url);
        } catch {
          /* non-critical */
        }
      }
    },
    [syncUrl],
  );
  return [choice, set, resolved];
}
