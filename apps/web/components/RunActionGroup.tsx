"use client";
// User intent: the Eval Lab run dialog has too many actions for one row; each job (publish, download, splat, animate,
// run) gets a labelled group that wraps as a unit, so nothing overflows and nothing hides behind a menu. A group whose
// children all render nothing (no file to download, runner does not know the run) hides itself instead of showing an empty box.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import styles from "./EvalWorkspace.module.css";

export default function RunActionGroup({ label, children, apart }: { label: string; children: ReactNode; /** kept away from the rest (destructive) */ apart?: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  const [empty, setEmpty] = useState(false);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    // Children such as the splat buttons render after a fetch, so watch for them appearing as well as for the first paint.
    const check = () => setEmpty(el.childElementCount === 0);
    check();
    const observer = new MutationObserver(check);
    observer.observe(el, { childList: true });
    return () => observer.disconnect();
  }, []);
  return (
    <section hidden={empty} className={styles.actionGroup + (apart ? " " + styles.actionGroupApart : "")} aria-label={label} data-testid={"run-actions-" + label.toLowerCase()}>
      <span className={styles.actionGroupLabel}>{label}</span>
      <div ref={body} className={styles.actionGroupBody}>{children}</div>
    </section>
  );
}
