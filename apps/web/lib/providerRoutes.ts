// User intent: one web-side table of provider routes (label, runner key field) so the
// badge, the runner key panel and the run reader agree. Which route a MODEL takes is
// never derived here: the harness decides (routing.py::provider_route) and the runner
// reports it as `provider_route` on contestants, catalog rows and run metrics.

export type ProviderRoute = "openrouter" | "anthropic" | "openai" | "google";

export type ProviderRouteInfo = {
  route: ProviderRoute;
  /** Vendor name, e.g. in "SAVE OPENAI KEY". */
  label: string;
  /** Badge text for a run or contestant on this route. */
  apiLabel: string;
  /** Hint shown in the empty key input. */
  keyPlaceholder: string;
};

/** Key-panel order: OpenRouter first, then the direct vendor routes. */
export const PROVIDER_ROUTES: readonly ProviderRouteInfo[] = [
  { route: "openrouter", label: "OpenRouter", apiLabel: "OpenRouter", keyPlaceholder: "sk-or-v1-…" },
  { route: "anthropic", label: "Anthropic", apiLabel: "Anthropic API", keyPlaceholder: "sk-ant-…" },
  { route: "openai", label: "OpenAI", apiLabel: "OpenAI API", keyPlaceholder: "sk-proj-…" },
  // The runner panel stores a Gemini API key; Vertex AI is set up on the runner machine.
  { route: "google", label: "Google", apiLabel: "Gemini API", keyPlaceholder: "AIza…" },
];

/** Badge labels for a route's non-default backend (metrics `provider_backend`). */
const BACKEND_API_LABELS: Record<string, string> = { vertex: "Vertex AI" };

export function isProviderRoute(value: unknown): value is ProviderRoute {
  return PROVIDER_ROUTES.some((info) => info.route === value);
}

/** Badge label for a recorded route (and backend, e.g. Google via Vertex AI); null for runs
 *  that predate the field or unknown values. */
export function routeApiLabel(route: unknown, backend?: unknown): string | null {
  const info = PROVIDER_ROUTES.find((entry) => entry.route === route);
  if (!info) return null;
  return (route === "google" && typeof backend === "string" && BACKEND_API_LABELS[backend]) || info.apiLabel;
}
