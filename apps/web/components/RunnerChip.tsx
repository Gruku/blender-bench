// User intent: the one small mark that says which runner a run or job is on, identical on every Eval Lab tab.
import styles from "./EvalWorkspace.module.css";
import { LOCAL_RUNNER } from "@/lib/runnerMark";

export default function RunnerChip({ runnerKey, label, title }: { runnerKey: string; label: string; title?: string }) {
  return (
    <span className={styles.runnerChip} data-local={runnerKey === LOCAL_RUNNER ? "true" : "false"} title={title ?? `Ran on ${label}`}>
      {label}
    </span>
  );
}
