// Local shim: @types/react-dom is not installed (deps are intentionally minimal).
// Only the server-render entry used by component tests needs a declaration.
declare module "react-dom/server" {
  export function renderToStaticMarkup(element: unknown): string;
  export function renderToString(element: unknown): string;
}
