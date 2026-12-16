// User intent: the Eval Lab's status polls must never pile up on a slow server or keep running in a tab
// nobody is looking at (a tablet left open), so a struggling runner or dev server is not hit harder.

export type PollOptions = {
  /** Run once right away (default true). */
  immediate?: boolean;
  /** Injected in tests. */
  doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
};

/**
 * Call `tick` every `ms`, skipping a beat while the previous call is still running or the page is
 * hidden, and catching up at once when the page becomes visible again. Returns the stop function.
 */
export function startPoll(tick: () => Promise<unknown> | unknown, ms: number, options: PollOptions = {}): () => void {
  const doc = options.doc ?? (typeof document !== "undefined" ? document : undefined);
  let busy = false;
  let stopped = false;
  const run = () => {
    if (stopped || busy || doc?.visibilityState === "hidden") return;
    busy = true;
    let result: Promise<unknown> | unknown;
    try {
      result = tick();
    } catch {
      busy = false;
      return;
    }
    void Promise.resolve(result).catch(() => { /* the caller reports its own failures */ }).finally(() => { busy = false; });
  };
  const onVisible = () => { if (doc?.visibilityState === "visible") run(); };
  if (options.immediate !== false) run();
  const timer = setInterval(run, ms);
  doc?.addEventListener("visibilitychange", onVisible);
  return () => {
    stopped = true;
    clearInterval(timer);
    doc?.removeEventListener("visibilitychange", onVisible);
  };
}
