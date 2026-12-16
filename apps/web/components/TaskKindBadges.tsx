// User intent: voters see what kind of task they're judging — one shared chip row
// (label + tooltip) fed by lib/taskKinds, used on /vote, /tasks and the compare view.
import type { TaskKind } from "@/lib/taskKinds";

export default function TaskKindBadges({ kinds }: { kinds: TaskKind[] }) {
  if (kinds.length === 0) return null;
  return (
    <span className="kind-chips">
      {kinds.map((k) => (
        <span key={k.id} className="kind-chip" title={k.hint} data-kind={k.id}>
          {k.label}
        </span>
      ))}
    </span>
  );
}
