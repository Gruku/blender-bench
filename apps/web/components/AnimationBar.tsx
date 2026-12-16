"use client";
// User intent: when a GLB carries animation clips, the 3D viewer's own controls bar gets PLAY/PAUSE, a clip
// picker, a time scrubber and a loop toggle. It renders nothing for a GLB without clips. On phones the row
// stays one line (PLAY, scrubber + clock, and one button naming the current clip that opens clips + LOOP).
import { useState, useSyncExternalStore } from "react";
import { formatClock, MAX_CLIP_BUTTONS } from "@/lib/glbAnimation";
import type { GlbPlayback } from "@/lib/glbPlayback";

export default function AnimationBar({
  playback,
  onUserAction,
}: {
  playback: GlbPlayback;
  /** Called after the person (not the clock, not a synced sibling) changed play state, loop or time. */
  onUserAction?: () => void;
}) {
  useSyncExternalStore(playback.subscribe, playback.getVersion, playback.getVersion);
  const [open, setOpen] = useState(false);
  const plan = playback.plan;
  const selected = playback.selected;
  if (!plan || !selected) return null;
  const { playing, loop, time, duration } = playback;
  const act = (fn: () => void) => () => {
    fn();
    onUserAction?.();
  };
  const multi = plan.options.length > 1;
  const manyOptions = plan.options.length > MAX_CLIP_BUTTONS;
  const canPlay = duration > 0;
  const pick = (id: string) => {
    playback.select(id);
    setOpen(false);
    onUserAction?.();
  };
  const clipChoices = !multi ? null : manyOptions ? (
    <select
      className="viewer-anim-select"
      aria-label="Animation clip"
      value={selected.id}
      title={selected.title}
      onChange={(e) => pick(e.target.value)}
    >
      {plan.options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  ) : (
    <div className="viewer-shade viewer-anim-clips" role="group" aria-label="Animation clip">
      {plan.options.map((o) => (
        <button
          key={o.id}
          type="button"
          className={selected.id === o.id ? "viewer-setting bl-btn on" : "viewer-setting bl-btn"}
          onClick={() => pick(o.id)}
          aria-pressed={selected.id === o.id}
          title={o.title}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
  const loopButton = (cls: string) => (
    <button
      type="button"
      className={(loop ? "viewer-setting bl-btn on " : "viewer-setting bl-btn ") + cls}
      onClick={act(() => playback.setLoop(!loop))}
      aria-pressed={loop}
      title="Loop the animation"
    >
      <span className={loop ? "toggle-icon on" : "toggle-icon"} aria-hidden="true">
        <i />
      </span>
      LOOP
    </button>
  );
  return (
    <div
      className="viewer-anim"
      role="group"
      aria-label="Animation"
      data-anim-playing={playing ? "1" : "0"}
      data-anim-time={time.toFixed(2)}
      data-anim-clip={selected.id}
      data-anim-duration={duration.toFixed(2)}
      data-anim-multi={multi ? "1" : "0"}
    >
      <button
        type="button"
        className={playing ? "viewer-setting viewer-anim-play bl-btn on" : "viewer-setting viewer-anim-play bl-btn"}
        onClick={act(() => playback.toggle())}
        aria-pressed={playing}
        disabled={!canPlay}
        title={playing ? "Pause the animation" : "Play the animation"}
      >
        {playing ? "PAUSE" : "PLAY"}
      </button>
      {clipChoices}
      <div className="viewer-anim-seek">
        <input
          type="range"
          className="viewer-anim-scrub"
          aria-label="Animation time"
          aria-valuetext={`${formatClock(time)} of ${formatClock(duration)}`}
          min={0}
          max={duration > 0 ? duration : 1}
          step={0.01}
          value={time}
          disabled={!canPlay}
          onChange={(e) => {
            playback.seek(Number(e.target.value));
            onUserAction?.();
          }}
        />
        <span className="viewer-anim-time" aria-hidden="true">
          {formatClock(time)} / {formatClock(duration)}
        </span>
      </div>
      {loopButton("viewer-anim-loop")}
      {multi && (
        <button
          type="button"
          className={open ? "viewer-setting viewer-anim-more bl-btn on" : "viewer-setting viewer-anim-more bl-btn"}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          title={`Clip: ${selected.title}. Choose a clip or loop.`}
        >
          <span className="viewer-anim-more-label">{selected.label}</span> &#9662;
        </button>
      )}
      {multi && open && (
        <div className="viewer-anim-panel" role="group" aria-label="Clip and loop">
          {clipChoices}
          {loopButton("viewer-anim-panel-loop")}
        </div>
      )}
    </div>
  );
}
