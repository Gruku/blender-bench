// User intent: let voters and visitors see a task's reference images in prod without
// exposing anything else under tasks/ — serves a file only if its exact relative
// path is listed in the task's `references` and it is an image.
import path from "node:path";
import { getTask, tasksDir } from "@/lib/tasksData";
import { referenceImagePaths } from "@/lib/taskReferences";
import { serveFile } from "@/lib/serveArtifact";

export const dynamic = "force-dynamic";

const CONTENT_TYPE: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export async function GET(
  req: Request,
  { params }: { params: Promise<{ task: string; path: string[] }> },
) {
  const { task: id, path: segments } = await params;
  const notFound = () => new Response("Not found", { status: 404 });
  const rel = segments.join("/");
  const task = getTask(id);
  if (!task || !referenceImagePaths(task).includes(rel)) return notFound();

  const root = path.resolve(tasksDir());
  const filePath = path.resolve(root, rel);
  const within = path.relative(root, filePath);
  if (within.startsWith("..") || path.isAbsolute(within)) return notFound();
  const type = CONTENT_TYPE[path.extname(filePath).toLowerCase()];
  return type ? serveFile(filePath, type, req) : notFound();
}
