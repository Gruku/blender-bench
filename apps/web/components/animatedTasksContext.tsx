"use client";
// User intent: Eval Lab panels only know a task id (queue rows, run cards); this hands them the server-computed
// set of animated task ids so each can show the shared AnimatedTaskIcon without re-parsing task files.
import { createContext, useContext } from "react";
import AnimatedTaskIcon from "./AnimatedTaskIcon";

export const AnimatedTasksContext = createContext<ReadonlySet<string>>(new Set());

/** Task ids judged on their video (never held for a splat): what the OUTPUTS line of a run card says voting does. */
export const VideoTasksContext = createContext<ReadonlySet<string>>(new Set());

/** The animation icon for a task id, from the surrounding AnimatedTasksContext. */
export function TaskAnimIcon({ task }: { task?: string | null }) {
  const animated = useContext(AnimatedTasksContext);
  return <AnimatedTaskIcon animated={!!task && animated.has(task)} />;
}
