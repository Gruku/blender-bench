// User intent: operator-only cue for which API a run used (Anthropic, OpenAI or Google direct vs
// OpenRouter); renders nothing for runs that predate the field so they are never mislabelled.
import styles from "./EvalWorkspace.module.css";
import { routeApiLabel } from "@/lib/providerRoutes";

export function routeLabel(route: unknown, backend?: unknown): string | null {
  return routeApiLabel(route, backend);
}

export default function RouteBadge({ route, backend }: { route: unknown; backend?: unknown }) {
  const label = routeLabel(route, backend);
  return label ? <span className={styles.versionBadge}>{label}</span> : null;
}
