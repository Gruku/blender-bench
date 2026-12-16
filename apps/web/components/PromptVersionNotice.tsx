/**
 * User intent: a calm, non-blocking notice on the voting and comparison pages
 * that the compared runs answered different task-prompt versions, with an
 * expandable word-level diff of what changed, plus our judgement (breaking or
 * compatible). Never rendered on the blind /vote page: pairing never crosses a
 * breaking change, and a version label there would be an identity side channel.
 */
import { useMemo } from "react";
import {
  promptChanges,
  type DiffSegment,
  type PromptVersionNotice as Notice,
} from "@/lib/promptVersions";

function DiffBody({ diff, from, to }: { diff: DiffSegment[]; from: string; to: string }) {
  return (
    <div className="pv-diff-body" aria-label={`prompt diff ${from} to ${to}`}>
      {diff.map((seg, i) =>
        seg.kind === "add" ? (
          <ins key={i} className="pv-add">
            {seg.text}
          </ins>
        ) : seg.kind === "del" ? (
          <del key={i} className="pv-del">
            {seg.text}
          </del>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </div>
  );
}

function ChangeBlock({
  open,
  from,
  to,
  diff,
  missing,
}: {
  open?: boolean;
  from: string;
  to: string;
  diff: DiffSegment[] | null;
  /** Versions whose prompt text could not be found. */
  missing: string[];
}) {
  return (
    <details className="pv-diff" open={open}>
      <summary>
        What changed: {from} &rarr; {to}
      </summary>
      {diff ? (
        <DiffBody diff={diff} from={from} to={to} />
      ) : (
        <div className="pv-diff-body pv-missing">
          The prompt text for {missing.length ? missing.join(" and ") : `${from} or ${to}`} is not available, so the
          difference cannot be shown.
        </div>
      )}
    </details>
  );
}

/** Non-blind (/sandbox) notice with per-run attribution. */
export default function PromptVersionNotice({ notice }: { notice: Notice }) {
  const changes = useMemo(() => promptChanges(notice), [notice]);
  const distinct = new Set(notice.sides.filter((s) => s.version !== null).map((s) => s.version));
  const different = distinct.size > 1;
  const breaking = notice.judgement === "breaking";
  const heading = breaking
    ? "BREAKING PROMPT CHANGE: these runs are not comparable"
    : different
      ? notice.sides.length === 2
        ? "The two runs were generated from different versions of this prompt (a compatible change)"
        : "These runs were generated from different versions of this prompt (a compatible change)"
      : "The prompt version of some runs is unknown, so they may not have answered the same prompt";

  return (
    <div
      className={`pv-notice${breaking ? " pv-breaking" : ""}`}
      role="note"
      aria-label="prompt versions"
      data-testid="prompt-version-notice"
      data-judgement={notice.judgement}
    >
      <div className="pv-hd">{heading}</div>
      <ul className="pv-sides">
        {notice.sides.map((side, i) => (
          <li key={i} className={`pv-side${side.version === null ? " pv-unknown" : ""}`}>
            <span className="pv-label">{side.label}</span> <b>{side.version ?? "prompt version unknown"}</b>
          </li>
        ))}
      </ul>
      {different &&
        changes.map((c) => (
          <ChangeBlock
            open={breaking}
            key={`${c.from.version}-${c.to.version}`}
            from={c.from.version}
            to={c.to.version}
            diff={c.diff}
            missing={[c.from, c.to].filter((s) => s.text === null).map((s) => s.version)}
          />
        ))}
    </div>
  );
}
