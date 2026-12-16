// User intent: one shared "Archived" / "Calibration" badge so every place a task is listed or shown marks retired tasks identically.
import { taskStatus, type TaskStatus } from "@/lib/promptCompose";

export default function TaskStatusBadge({ status }: { status?: TaskStatus | string | null }) {
  const s = taskStatus({ status });
  if (s === "active") return null;
  return <span className="archive-badge" data-status={s}>{s === "archived" ? "ARCHIVED" : "CALIBRATION"}</span>;
}
