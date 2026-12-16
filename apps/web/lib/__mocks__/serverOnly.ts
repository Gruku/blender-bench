// Stand-in for the `server-only` guard package under vitest. Next resolves the
// real package to a no-op via the `react-server` export condition; vitest runs
// without that condition, so we alias the import to this empty module instead.
export {};
