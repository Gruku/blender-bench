"use client";
import { Fragment, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import VotePanel, { type PairData } from "./VotePanel";
import { DimensionVoteProvider, DimensionSidebar } from "./DimensionVote";
import { ImageModalProvider } from "./ImageModal";
import AnimatedTaskIcon from "./AnimatedTaskIcon";
import { taskIdLabel } from "@/lib/taskVariants";

type TopRow = { label: string; score: string };

/**
 * The complete blind voting booth (bench-window chrome + blind arena + vote bar
 * + reveal), shared by /vote and the landing page so there is no duplicated
 * logic. The right sidebar always carries the optional dimension-voting section
 * (web-launch-021); `showControls` additionally adds the landing controls around
 * it — a task cycler that deals a filtered pair, a SKIP PAIR that re-deals without
 * recording, and the mini leaderboard. The arena DOM carries only tokens — never
 * run ids or names. Chip/lens state is shared with the panel via
 * DimensionVoteProvider so the vote POST stays atomic.
 *
 * `pair` is nullable: when there are no votable pairs the booth chrome (frame,
 * title bar, header, and — with controls — the task selector + mini leaderboard)
 * stays put and an in-idiom empty message renders inside the arena, rather than
 * the whole booth collapsing to a bare note (web-launch-023).
 */
export default function VoteBooth({
  pair,
  showControls = false,
  tasks = [],
  activeTask = "all",
  top = [],
  taskBase = "/",
  embed,
  strip = false,
  onDeal,
}: {
  pair: PairData | null;
  showControls?: boolean;
  tasks?: string[];
  activeTask?: string;
  top?: TopRow[];
  /** Page the task cycler navigates on ("/" for the landing booth, "/vote"). */
  taskBase?: string;
  /** Embedded in someone else's iframe (/embed/vote): slim wordmark bar instead of the site chrome; compact drops the chips sidebar. */
  embed?: { compact: boolean };
  /** The top of another page (/gallery): one-click voting (no SUBMIT, UNDO toast), no sidebar, viewers capped to part of the screen. */
  strip?: boolean;
  /** Strip only: deal the next pair in place (the strip owns its pair; SKIP, a cast vote and a restored page all ask for it). */
  onDeal?: () => void;
}) {
  const router = useRouter();

  const options = ["all", ...tasks];
  const idx = Math.max(0, options.indexOf(activeTask));
  const taskHref = (dir: number) => {
    const next = options[(idx + dir + options.length) % options.length];
    return next === "all" ? taskBase : `${taskBase}?task=${encodeURIComponent(next)}`;
  };

  // The landing task cycler + SKIP PAIR (top of the sidebar), only with controls.
  const taskControls = showControls ? (
    <>
      <span className="lbl">TASK</span>
      <div className="bl-num">
        <Link prefetch={false} className="arr" href={taskHref(-1)} aria-label="previous task">
          &#9664;
        </Link>
        <span className="val" title={activeTask}>{taskIdLabel(activeTask)}</span>
        <Link prefetch={false} className="arr" href={taskHref(1)} aria-label="next task">
          &#9654;
        </Link>
      </div>
      <button className="bl-btn hot" onClick={() => router.refresh()}>
        &#9197; SKIP PAIR
      </button>
    </>
  ) : null;

  // The mini leaderboard (bottom of the sidebar), only with controls.
  const topControls = showControls ? (
    <>
      <span className="lbl">TOP OF THE BENCH</span>
      <div className="mini-lb">
        {top.map((row, i) => (
          <div key={row.label} className={i === 0 ? "top" : undefined}>
            <span>
              {i + 1} {row.label}
            </span>
            <span>{row.score}</span>
          </div>
        ))}
      </div>
      <Link prefetch={false} className="bl-btn" href="/leaderboard">
        FULL LEADERBOARD &#9654;
      </Link>
    </>
  ) : null;

  // Compose the sidebar from its present blocks, joining them with the retro
  // divider only where two blocks actually meet (no doubled/leading rules). The
  // dimension section only appears when there's a live pair to rate.
  const sidebarBlocks = strip
    ? []
    : [taskControls, pair && !embed?.compact ? <DimensionSidebar key="dims" /> : null, topControls].filter(Boolean);
  const sidebar =
    sidebarBlocks.length > 0 ? (
      <div className="ctrl">
        {sidebarBlocks.map((block, i) => (
          <Fragment key={i}>
            {i > 0 && <hr />}
            {block}
          </Fragment>
        ))}
      </div>
    ) : null;

  return (
    <ImageModalProvider>
      <div
        className={`bench-wrap vote-booth${embed ? " vote-booth-embed" : ""}${strip ? " vote-booth-strip" : ""}`}
        data-fit={!embed && pair?.aspect ? "" : undefined}
        style={!embed && pair?.aspect ? ({ "--pair-aspect": pair.aspect } as CSSProperties) : undefined}
      >
        <div className="bench-scroll">
          <div className="bl-frame">
            <div className="bl-title">
              <span className="lamp" aria-hidden="true"></span>{" "}
              {embed && (
                <>
                  <a className="embed-brand" href="/?utm_source=embed" target="_blank" rel="noopener" title="Open Blender-Bench in a new tab">
                    Blender-Bench
                  </a>{" "}
                  — blind vote ·{" "}
                </>
              )}
              <span className="bl-task">
                {pair ? taskIdLabel(pair.task) : activeTask !== "all" ? taskIdLabel(activeTask) : "no pairs"}
              </span>
              {pair?.animated && <> <AnimatedTaskIcon animated /></>}
              {embed ? (
                <a className="embed-open" href="/vote?utm_source=embed" target="_blank" rel="noopener">
                  open full site &#9654;
                </a>
              ) : (
                <span className="bl-blind">blind vote · names hidden until you vote</span>
              )}
            </div>
            <div className="bl-app">
              <div className="bench">
                {pair ? (
                  <DimensionVoteProvider tokenA={pair.a.token} tokenB={pair.b.token} pairLens={pair.lens}>
                    <VotePanel pair={pair} embed={!!embed} oneClick={strip} onDeal={onDeal} />
                    {sidebar}
                  </DimensionVoteProvider>
                ) : (
                  <>
                    <div className="arena-col">
                      <div className="arena">
                        <div className="booth-empty">
                          <b>no pairs to vote on yet</b>
                          <span>
                            the blind bench needs two runs of the same task with renders on disk.
                          </span>
                        </div>
                      </div>
                    </div>
                    {sidebar}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </ImageModalProvider>
  );
}
