// User intent: the site must be findable as "BlenderBench AI", and every page and shared link must say what it
// is and show a picture. All page metadata and structured data come from here.
import type { Metadata } from "next";
import { SITE_URL } from "./site";

export const BRAND = "BlenderBench AI";
export const HOME_TITLE = `${BRAND} — which AI model is best at 3D in Blender?`;
export const SITE_DESCRIPTION =
  "BlenderBench AI (Blender-Bench) tests AI models at building 3D scenes in Blender. Compare their renders, vote on blind pairs and see which LLM ranks best.";
/** Site-wide preview picture (public/og.jpg), for pages with no render of their own. */
export const DEFAULT_OG_IMAGE = "/og.jpg";

/** Cut at a word boundary, for descriptions search results would cut anyway. */
export function clip(text: string, max = 160): string {
  const flat = text.replace(/[#*_`>]+/g, "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > 0 ? space : cut.length).replace(/[.,;:—-]+$/, "")}…`;
}

type Page = {
  /** Page name without the brand; omit for the home title. */
  title?: string;
  description?: string;
  /** Canonical path, e.g. "/leaderboard". */
  path: string;
  image?: string | null;
};

/** Next replaces openGraph/twitter wholesale per page, so each page gets the complete set. */
export function pageMetadata({ title, description = SITE_DESCRIPTION, path, image }: Page): Metadata {
  const full = title ? `${title} — ${BRAND}` : HOME_TITLE;
  const picture = image || DEFAULT_OG_IMAGE;
  return {
    title: full,
    description,
    alternates: { canonical: path, types: { "text/plain": "/llms.txt" } },
    openGraph: { type: "website", siteName: BRAND, url: path, title: full, description, images: [{ url: picture, alt: full }] },
    twitter: { card: "summary_large_image", title: full, description, images: [picture] },
  };
}

export function websiteJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: BRAND,
    alternateName: ["Blender-Bench", "BlenderBench"],
    url: SITE_URL,
    description: SITE_DESCRIPTION,
  };
}

export function breadcrumbJsonLd(crumbs: { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [{ name: BRAND, path: "/" }, ...crumbs].map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      item: `${SITE_URL}${c.path}`,
    })),
  };
}
