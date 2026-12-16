import Link from "next/link";
import { GITHUB_URL } from "@/lib/links";
import { listRuns } from "@/lib/runsData";
import { listVotes } from "@/lib/votesData";

export default function SiteFooter() {
  const runs = listRuns();
  const contestants = new Set(runs.map((r) => r.contestant)).size;
  const votes = listVotes().length;
  return (
    <>
      <div className="uc"></div>
      <div className="rm-links" style={{ marginTop: 14 }}>
        <a href={GITHUB_URL}>Source on GitHub</a>{" "}
        ·{" "}
        <Link href="/embed" prefetch={false}>
          Embed the vote
        </Link>
      </div>
      <div className="ring" aria-hidden="true">
        [ &lt;&lt; prev | <span>the LLM-eval webring</span> | next &gt;&gt; ] · <span>sign our guestbook</span>
      </div>
      <div className="counter">
        Votes cast on this bench: <b>{String(votes).padStart(6, "0")}</b> · {runs.length} runs ·{" "}
        {contestants} contestants
      </div>
      <div className="foot">
        Best viewed with Netscape Navigator 4.07 at 800×600 · real runs, live ratings
      </div>
    </>
  );
}
