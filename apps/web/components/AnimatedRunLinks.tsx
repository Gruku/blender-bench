// User intent: tie an animated version and the scene it was made from together on the run page, both ways: the animation
// shows where it came from (still, link, state, hint) and the source lists its animated versions.
import Link from "next/link";
import type { RunSummary } from "@/lib/runsData";
import { renderUrl } from "@/lib/artifacts";
import { imageUrl } from "@/lib/imageUrl";
import { contestantLabel } from "@/lib/contestantLabel";
import { formatStampDate, runShortLabel } from "@/lib/runLabel";
import { SOURCE_STATE_CHIP, type SourceState } from "@/lib/variantRuns";

const NO_MOTION_TITLE = "Nothing but the camera moved, so this run is not offered for voting.";

/** On an animated version's page: the scene it started from. */
export function AnimatedFromCard({ run, source, state }: { run: RunSummary; source: RunSummary | null; state: SourceState }) {
  const variant = run.variant;
  if (!variant) return null;
  const chip = SOURCE_STATE_CHIP[state];
  const file = source?.renderFiles[0];
  return (
    <div className="bl-app" id="animated-from" data-testid="animated-from">
      <div className="bl-hdr">
        <span className="brand">ANIMATED FROM</span>
        {run.noMotion === true && <span className="kind-chip" title={NO_MOTION_TITLE} data-testid="no-motion-chip">NO MOTION · NOT VOTED ON</span>}
      </div>
      <div className="bl-vp animated-from">
        {source && file ? (
          <Link href={`/runs/${source.id}`} className="animated-from-still" data-testid="animated-from-still">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={imageUrl(renderUrl(source.id, file), 320)} alt={`The scene before animation (${runShortLabel(source)})`} loading="lazy" />
          </Link>
        ) : (
          <div className="animated-from-none">scene not available</div>
        )}
        <div className="animated-from-text">
          <div>
            {source ? (
              <Link href={`/runs/${source.id}`} data-testid="animated-from-link">The scene this model built: {runShortLabel(source)} &rarr;</Link>
            ) : (
              <>The scene this model built is no longer in this list.</>
            )}
          </div>
          <div className="animated-from-meta">
            {contestantLabel(run.contestant)} animated its own scene
            {source ? ` of ${formatStampDate(source.stamp)}` : ""}. The animation keeps its own copy of that scene.
          </div>
          {variant.hint && <div className="animated-from-meta">Hint from the task: <i>{variant.hint}</i></div>}
          <div className="animated-from-chips">
            {chip && <span className="kind-chip" title={chip.title} data-testid="source-state-chip">{chip.label}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

/** On a normal run's page: the animated versions made from it. */
export function AnimatedVersions({ versions }: { versions: RunSummary[] }) {
  if (versions.length === 0) return null;
  return (
    <div className="bl-app" id="animated-versions" data-testid="animated-versions">
      <div className="bl-hdr">
        <span className="brand">ANIMATED VERSIONS</span>
        <span className="stats">{versions.length} made from this scene</span>
      </div>
      <div className="bl-vp animated-versions">
        {versions.map((v) => {
          const file = v.renderFiles[0];
          return (
            <Link key={v.id} href={`/runs/${v.id}`} className="animated-version" data-testid="animated-version">
              {file ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={imageUrl(renderUrl(v.id, file), 160)} alt="" loading="lazy" />
              ) : (
                <span className="animated-from-none">no render</span>
              )}
              <span>
                {runShortLabel(v)} · {v.status}
                {v.noMotion === true && <span className="kind-chip" title={NO_MOTION_TITLE}>NO MOTION</span>}
              </span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
