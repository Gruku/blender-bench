// User intent: the pure half of the per-run "DOWNLOAD HTML" action (SplatShare): where the console serves the standalone
// splat page, what its status means, and what the button and the line beside it say, so the component stays a thin view.
import { runnerPath } from "@/lib/evalWorkspace";

export type ShareState = "none" | "packing" | "ready" | "failed" | "unavailable";

/** GET/POST /api/runs/<id>/splat-html on the console that holds the run. */
export type ShareStatus = {
  run_id: string;
  state: ShareState;
  filename: string;
  /** ready */
  bytes?: number;
  level?: number;
  splats?: number;
  /** packing: the harness's progress lines, newest last */
  messages?: string[];
  seconds?: number;
  /** failed */
  error?: string;
  /** unavailable */
  reason?: string;
};

/** What the person sees: the click's own steps first, then the console's reported state. */
export type SharePhase = "idle" | "finding" | "starting" | "packing" | "ready" | "error";

export const shareStatusPath = (run: string) => `api/runs/${encodeURIComponent(run)}/splat-html`;

export const shareStatusUrl = (run: string, runnerId?: string | null) => runnerPath(shareStatusPath(run), runnerId);

export const shareFileUrl = (run: string, runnerId?: string | null) => runnerPath(`${shareStatusPath(run)}/file`, runnerId);

export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

export function fmtSeconds(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

/** The button: one verb for the state it is in; disabled while it is working so a second click cannot double-start. */
export function shareButton(phase: SharePhase): { label: string; disabled: boolean; title: string } {
  switch (phase) {
    case "finding":
      return { label: "FINDING RUNNER…", disabled: true, title: "Looking for the runner that holds this run's splat" };
    case "starting":
      return { label: "STARTING…", disabled: true, title: "Asking the runner to pack the page" };
    case "packing":
      return { label: "PACKING HTML…", disabled: true, title: "The runner is packing the splat into one HTML file (CPU only, can take a few minutes)" };
    default:
      return {
        label: "DOWNLOAD HTML",
        disabled: false,
        title: "One self-contained HTML file with this splat, hero camera, sky and the Blender-Bench viewer. Opens offline by double-click.",
      };
  }
}

/** The line beside the button (null = nothing to say). */
export function shareLine(phase: SharePhase, status: ShareStatus | null, error: string | null, runnerName?: string): { tone: "info" | "good" | "bad"; text: string } | null {
  if (phase === "error" || (phase === "idle" && error)) return { tone: "bad", text: error ?? "Could not pack the page." };
  if (status?.state === "unavailable") return { tone: "bad", text: `No downloadable splat${runnerName ? ` on ${runnerName}` : ""}: ${status.reason ?? "not finished"}.` };
  if (phase === "packing") {
    const last = status?.messages?.length ? status.messages[status.messages.length - 1].replace(/^[^:]+:\s*/, "") : "preparing";
    return { tone: "info", text: `${last}${status?.seconds ? ` · ${fmtSeconds(status.seconds)}` : ""}` };
  }
  if (phase === "starting" || phase === "finding") return null;
  if (phase === "ready" && status?.state === "ready") {
    const bits = [status.bytes != null ? fmtBytes(status.bytes) : null, status.level != null ? `LOD ${status.level}` : null, status.splats != null ? `${status.splats.toLocaleString("en-US")} splats` : null];
    return { tone: "good", text: `Ready${bits.some(Boolean) ? ` · ${bits.filter(Boolean).join(" · ")}` : ""}` };
  }
  return null;
}

/** Which console to ask when several answered: one already holding a finished or running pack, else one with a splat. */
export function pickHolder<T extends { status: ShareStatus }>(holders: T[]): T | null {
  const rank = (s: ShareStatus) => (s.state === "ready" ? 0 : s.state === "packing" ? 1 : s.state === "none" || s.state === "failed" ? 2 : 3);
  return [...holders].sort((a, b) => rank(a.status) - rank(b.status))[0] ?? null;
}
