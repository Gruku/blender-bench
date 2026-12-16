/** Widths the media routes will resize to (lib/imageVariants.ts encodes them as WebP). */
export const IMAGE_WIDTHS = [160, 320, 640, 960, 1280] as const;
export type ImageWidth = (typeof IMAGE_WIDTHS)[number];

/** Keep absolute/external images and videos unchanged; only our media routes
 * implement display variants. Full-size image modal URLs never use this helper. */
export function imageUrl(src: string | undefined, width: ImageWidth): string | undefined {
  if (!src || !/^\/api\/(?:renders|vote-asset)\//.test(src) || !/\.(png|jpe?g|webp)$/i.test(src.split("?")[0])) return src;
  return `${src}${src.includes("?") ? "&" : "?"}width=${width}`;
}

/** 640 / 960 / 1280 WebP of a hero render as a srcset (phones take 640), plus the 1280 as the plain src. */
export function posterSrcSet(src: string | undefined | null): { src: string; srcSet: string } | null {
  if (!src) return null;
  const at = (w: ImageWidth) => imageUrl(src, w)!;
  if (at(640) === src) return { src, srcSet: "" }; // not one of our media routes: no variants exist
  return { src: at(1280), srcSet: `${at(640)} 640w, ${at(960)} 960w, ${at(1280)} 1280w` };
}
