import { permanentRedirect } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * Legacy route: the comparison view now lives at /sandbox (full-width). Keep old
 * bookmarks and external shares working by permanently redirecting here, carrying
 * every query param (task, who, and the legacy a/b run-ids) through untouched.
 */
export default async function CompareRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) qs.append(key, v);
  }
  const query = qs.toString();
  permanentRedirect(query ? `/sandbox?${query}` : "/sandbox");
}
