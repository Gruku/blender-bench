// User intent: one canonical public origin for the site, so metadata, robots.txt
// and the sitemap all point Google at the same URLs.
export const SITE_URL = (process.env.SITE_URL ?? "https://blenderbench.realityreprojector.com").replace(/\/$/, "");
