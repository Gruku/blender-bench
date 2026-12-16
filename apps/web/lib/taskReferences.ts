// User intent: reference images are public to voters, but only the exact image
// files a task's frontmatter lists — one pure place decides which those are and
// what their URL is, shared by the asset route and every page that shows them.
import type { BenchTask } from "./promptCompose";

export const REF_IMAGE_RE = /\.(png|jpe?g|webp)$/i;

/** Listed references that are displayable images (`.blend` inputs are not). */
export function referenceImagePaths(task: Pick<BenchTask, "references"> | null | undefined): string[] {
  return (task?.references ?? []).filter((p) => REF_IMAGE_RE.test(p) && !p.split(/[\\/]/).includes(".."));
}

export function taskAssetUrl(taskId: string, relPath: string): string {
  return `/api/task-asset/${encodeURIComponent(taskId)}/${relPath.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * The attribution line for one reference file, read from the task's SOURCES.md
 * (`## <file>` section, `- Attribution: …` bullet). Clips carry the image off-site,
 * so the licence credit has to travel inside the pixels; null when none is recorded.
 */
export function referenceCredit(sourcesMd: string, relPath: string): string | null {
  const file = relPath.split(/[\\/]/).pop() ?? relPath;
  let inSection = false;
  for (const line of sourcesMd.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      inSection = heading[1] === file;
      continue;
    }
    const credit = inSection && /^\s*-\s*Attribution:\s*(.+?)\s*$/.exec(line);
    if (credit) return credit[1];
  }
  return null;
}

export function referenceUrls(task: Pick<BenchTask, "id" | "references"> | null | undefined): string[] {
  return task ? referenceImagePaths(task).map((p) => taskAssetUrl(task.id, p)) : [];
}
