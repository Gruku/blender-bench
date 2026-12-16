// User intent: one small, consistent mark next to a task's name that says "this task is animated and judged on
// video" - pure markup so server pages and client panels share it (Eval Lab resolves ids via AnimatedTasksContext).
export const ANIMATED_TASK_LABEL = "Animated task: judged on video";

/** A film-strip frame with a play triangle. Renders nothing for a task that is not animated. */
export default function AnimatedTaskIcon({ animated }: { animated?: boolean }) {
  if (!animated) return null;
  return (
    <svg
      className="anim-task-icon"
      role="img"
      aria-label={ANIMATED_TASK_LABEL}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    >
      <title>{ANIMATED_TASK_LABEL}</title>
      <rect x="1.5" y="3" width="13" height="10" rx="1" />
      <path d="M4.5 3v10M11.5 3v10" />
      <path d="M7 6.2v3.6l2.6-1.8z" fill="currentColor" stroke="none" />
    </svg>
  );
}
