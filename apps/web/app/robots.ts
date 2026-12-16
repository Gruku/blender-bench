// User intent: let search engines index the public site (so it shows up on Google)
// while keeping operator/admin and API routes out of the index.
import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    // /api/renders/ stays open: link previews and image search fetch the pictures from there.
    // The gallery's compare tray puts the picked runs in the address: one URL per pair of runs, millions in all, every one
    // the same page. Crawlers followed them by the thousand, so they are not to be fetched at all.
    rules: { userAgent: "*", allow: ["/", "/api/renders/"], disallow: ["/api/", "/admin", "/dev/", "/gallery?*cmpA=", "/gallery?*cmpB="] },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
