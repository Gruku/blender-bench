"use client";
// User intent: the gallery gets ~9x the traffic of /vote and almost nobody votes from it, so /gallery opens with a live
// one-click blind-vote booth. It deals its own pair exactly like /vote (never following the scene picker, whose grid shows
// model names) and keeps it across gallery navigation, changing only after a vote, a SKIP or a restored page. Narrow screens
// get one call to action into /vote and never mount the booth.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import VoteBooth from "./VoteBooth";
import type { PairData } from "./VotePanel";

const WIDE = "(min-width: 1201px)";
const subscribe = (cb: () => void) => {
  const mq = window.matchMedia(WIDE);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

export default function GalleryVoteStrip() {
  // Server and first client render say "narrow": phones get the button and never start a WebGL booth.
  const wide = useSyncExternalStore(subscribe, () => window.matchMedia(WIDE).matches, () => false);
  const [pair, setPair] = useState<PairData | null>(null);
  const [failed, setFailed] = useState(false);
  const dealing = useRef(false);

  const deal = useCallback(async () => {
    if (dealing.current) return;
    dealing.current = true;
    try {
      const res = await fetch("/api/vote-pair", { cache: "no-store" });
      const j = (await res.json()) as { pair: PairData | null };
      setPair(j.pair);
      setFailed(!j.pair);
    } catch {
      setFailed(true);
    } finally {
      dealing.current = false;
    }
  }, []);

  useEffect(() => {
    if (wide && !pair && !failed) void deal();
  }, [wide, pair, failed, deal]);

  // CSS hides the button from 1201px up and holds the booth's height there, so the grid does not jump when the pair arrives.
  const showCta = !wide || failed;
  return (
    <div className={failed ? "gal-vote failed" : "gal-vote"} data-testid="gallery-vote">
      <div className={showCta ? "gal-vote-cta-wrap show" : "gal-vote-cta-wrap"}>
        <Link prefetch={false} className="vote-cta gal-vote-cta" href="/vote">
          <span className="vote-cta-star">&#9733;</span> VOTE ON A PAIR <span className="vote-cta-star">&#9733;</span>
          <span className="vote-cta-sub">blind, one tap per vote, names hidden till you vote</span>
        </Link>
      </div>
      {wide && !failed && (
        <div className="bench-band gal-vote-band">
          <div className="gal-vote-hd">
            <span>VOTE ON A PAIR &mdash; one click, blind, names hidden until you vote</span>
            <Link prefetch={false} href="/vote">rate details / open full booth &#9654;</Link>
          </div>
          {pair && <VoteBooth pair={pair} strip onDeal={deal} />}
        </div>
      )}
    </div>
  );
}
