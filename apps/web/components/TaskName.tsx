// User intent: Eval Lab RESULTS used to show bare task ids; every place it lists a task shows the title with the id
// beside it (smaller, mono), so a run is recognised by name without losing the id the other views use.
import { TaskAnimIcon } from "./animatedTasksContext";
import styles from "./EvalWorkspace.module.css";

export default function TaskName({ id, title, block = false }: { id?: string | null; title?: string | null; block?: boolean }) {
  if (!id) return <span className={styles.taskName}>?</span>;
  return (
    <span className={`${styles.taskName} ${block ? styles.taskNameBlock : ""}`} data-testid="task-name">
      {title ? <><b>{title}</b>{" "}<TaskAnimIcon task={id} /><code className={styles.taskId}>{id}</code></> : <><b>{id}</b>{" "}<TaskAnimIcon task={id} /></>}
    </span>
  );
}
