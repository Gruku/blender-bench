// User intent: one repo-root resolution shared by every dev route that touches the local
// checkout (runner registry, run pull, content sync) so they can never disagree.
import path from "node:path";

/** BENCH_REPO_ROOT, else ../.. when running from apps/web, else cwd. */
export function defaultRepoRoot(): string {
  if (process.env.BENCH_REPO_ROOT) return path.resolve(process.env.BENCH_REPO_ROOT);
  const cwd = process.cwd();
  if (path.basename(cwd).toLowerCase() === "web" && path.basename(path.dirname(cwd)).toLowerCase() === "apps") {
    return path.resolve(cwd, "..", "..");
  }
  return cwd;
}
