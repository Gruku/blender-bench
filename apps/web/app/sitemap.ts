// User intent: give Google a full map of the public pages — static sections plus every
// published run and task — built at request time because runs are synced after the image.
import type { MetadataRoute } from "next";
import { listRuns } from "@/lib/runsData";
import { listTasks } from "@/lib/tasksData";
import { SITE_URL } from "@/lib/site";
import { runArtifacts } from "@/lib/artifacts";
import { imageUrl } from "@/lib/imageUrl";
import { stampDate } from "@/lib/runLabel";

export const dynamic = "force-dynamic";

const STATIC_PATHS = ["", "/leaderboard", "/vote", "/gallery", "/runs", "/tasks", "/methodology", "/about"];

export default function sitemap(): MetadataRoute.Sitemap {
  const runs = listRuns().filter((r) => r.status === "ok");
  // Newest first, so the first date seen for a task is its latest result. A date is only claimed when one is known.
  const taskDate = new Map<string, Date>();
  let latest: Date | undefined;
  for (const run of runs) {
    const at = stampDate(run.stamp);
    if (!at) continue;
    if (!latest || at > latest) latest = at;
    const known = taskDate.get(run.task);
    if (!known || at > known) taskDate.set(run.task, at);
  }
  const entries: MetadataRoute.Sitemap = STATIC_PATHS.map((p) => ({
    url: `${SITE_URL}${p}`,
    lastModified: latest,
    changeFrequency: "daily",
    priority: p === "" ? 1 : 0.8,
  }));
  for (const task of listTasks()) {
    if (task.status === "calibration") continue;
    entries.push({ url: `${SITE_URL}/tasks/${task.id}`, lastModified: taskDate.get(task.id), changeFrequency: "weekly", priority: 0.6 });
  }
  for (const run of runs) {
    const picture = imageUrl(runArtifacts(run).frames[0], 1280);
    entries.push({
      url: `${SITE_URL}/runs/${run.id}`,
      lastModified: stampDate(run.stamp) ?? undefined,
      changeFrequency: "monthly",
      priority: 0.5,
      // Next writes image URLs into the XML as they are, so "&" has to arrive escaped.
      ...(picture ? { images: [`${SITE_URL}${picture.replace(/&/g, "&amp;")}`] } : {}),
    });
  }
  return entries;
}
