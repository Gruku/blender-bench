// User intent: let a viewer examine the 2D textures that ship inside a GLB (what a game-asset task really hands in). This module is the pure
// part: which images a loaded scene carries, which material slots use each, their size/format/bytes, and the channel filter the inspector
// previews them with. It reads three materials and the GLTFLoader parser by shape only, so it is testable without WebGL.

/** The slice of a three Texture the inspector reads. */
export type TextureLike = {
  name?: string;
  uuid?: string;
  /** three's shared pixel source: two Texture objects with different samplers over one image share it. */
  source?: object | null;
  image?: unknown;
  userData?: { mimeType?: string } | null;
  isCompressedTexture?: boolean;
  isDataTexture?: boolean;
  colorSpace?: string;
};

export type MaterialLike = { name?: string } & Record<string, unknown>;

/** What the GLB itself says about one texture (the parser's JSON): its MIME type and stored byte size. */
export type TextureMeta = { mime?: string | null; bytes?: number | null; name?: string | null };

/** Material property -> the glTF slot name a person knows it by. Order is the order slots are listed in. */
const SLOT_PROPS: readonly (readonly [string, string])[] = [
  ["map", "Base colour"],
  ["normalMap", "Normal"],
  ["metalnessMap", "Metalness"],
  ["roughnessMap", "Roughness"],
  ["aoMap", "Occlusion"],
  ["emissiveMap", "Emissive"],
  ["alphaMap", "Alpha"],
  ["bumpMap", "Bump"],
  ["displacementMap", "Displacement"],
  ["lightMap", "Light map"],
  ["clearcoatMap", "Clearcoat"],
  ["clearcoatRoughnessMap", "Clearcoat roughness"],
  ["clearcoatNormalMap", "Clearcoat normal"],
  ["sheenColorMap", "Sheen colour"],
  ["sheenRoughnessMap", "Sheen roughness"],
  ["transmissionMap", "Transmission"],
  ["thicknessMap", "Thickness"],
  ["iridescenceMap", "Iridescence"],
  ["iridescenceThicknessMap", "Iridescence thickness"],
  ["specularIntensityMap", "Specular intensity"],
  ["specularColorMap", "Specular colour"],
  ["anisotropyMap", "Anisotropy"],
];

const isTexture = (v: unknown): v is TextureLike & { isTexture: true } => !!v && typeof v === "object" && (v as { isTexture?: boolean }).isTexture === true;

export type SlotUse = { material: string; slot: string };

/** Every material under a scene root, once each (a mesh's material may be one or an array). */
export function collectMaterials(root: { traverse(fn: (o: unknown) => void): void }): MaterialLike[] {
  const seen = new Set<MaterialLike>();
  root.traverse((o) => {
    const m = (o as { material?: MaterialLike | MaterialLike[] | null }).material;
    for (const x of Array.isArray(m) ? m : m ? [m] : []) seen.add(x);
  });
  return [...seen];
}

/**
 * The texture slots of one material. glTF stores metalness in B and roughness in G of ONE image, and three reads both props from it:
 * when they are the same texture they are reported as the single "Metallic-roughness" slot a glTF author thinks in.
 */
export function materialSlots(material: MaterialLike): { slot: string; texture: TextureLike }[] {
  const out: { slot: string; texture: TextureLike }[] = [];
  const metal = material.metalnessMap;
  const rough = material.roughnessMap;
  const packed = isTexture(metal) && metal === rough;
  for (const [prop, label] of SLOT_PROPS) {
    const t = material[prop];
    if (!isTexture(t)) continue;
    if (packed && prop === "roughnessMap") continue;
    out.push({ slot: packed && prop === "metalnessMap" ? "Metallic-roughness" : label, texture: t });
  }
  return out;
}

export type TextureEntry = {
  id: string;
  /** Texture name from the file, else "Texture N". */
  name: string;
  width: number;
  height: number;
  /** "image/png" etc., null when the file does not say. */
  mime: string | null;
  /** Short format label: PNG, JPEG, WebP, KTX2. */
  format: string;
  /** Stored size in the GLB, null when it cannot be told (e.g. embedded without a buffer view). */
  bytes: number | null;
  /** The image can be drawn to a 2D canvas (false for GPU-compressed KTX2 and raw data textures). */
  previewable: boolean;
  /** The decoded image (an ImageBitmap, HTMLImageElement or canvas), for drawing. */
  image: unknown;
  colorSpace: string | null;
  uses: SlotUse[];
};

export function formatLabel(mime: string | null | undefined): string {
  switch ((mime ?? "").toLowerCase()) {
    case "image/png": return "PNG";
    case "image/jpeg": case "image/jpg": return "JPEG";
    case "image/webp": return "WebP";
    case "image/avif": return "AVIF";
    case "image/ktx2": return "KTX2";
    case "": return "unknown";
    default: return (mime as string).replace(/^image\//i, "").toUpperCase();
  }
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return "size unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Pixel size of a decoded image of any kind three hands back; 0 x 0 when it has none (a closed ImageBitmap, a raw array). */
export function imageSize(image: unknown): { width: number; height: number } {
  const i = image as { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number } | null | undefined;
  if (!i || typeof i !== "object") return { width: 0, height: 0 };
  const width = i.naturalWidth || i.width || 0;
  const height = i.naturalHeight || i.height || 0;
  return { width: Number(width) || 0, height: Number(height) || 0 };
}

export type GltfJsonLike = {
  textures?: { source?: number; extensions?: Record<string, { source?: number } | undefined> }[];
  images?: { mimeType?: string; bufferView?: number; uri?: string; name?: string }[];
  bufferViews?: { byteLength?: number }[];
};
export type GltfParserLike = { json?: GltfJsonLike; associations?: { get(key: unknown): { textures?: number } | undefined } };

/** What the GLB's own JSON says about a texture: the image's MIME type, its stored bytes and its name. Empty when the parser has no record of it. */
export function gltfTextureMeta(parser: GltfParserLike | null | undefined, texture: TextureLike): TextureMeta {
  const json = parser?.json;
  const index = parser?.associations?.get(texture)?.textures;
  if (!json || typeof index !== "number") return {};
  const def = json.textures?.[index];
  if (!def) return {};
  // WebP / AVIF / KTX2 textures hang their image off an extension; the plain "source" is the PNG/JPEG fallback when both exist.
  const ext = Object.values(def.extensions ?? {}).find((e) => typeof e?.source === "number");
  const sourceIndex = typeof ext?.source === "number" ? ext.source : def.source;
  const image = typeof sourceIndex === "number" ? json.images?.[sourceIndex] : undefined;
  if (!image) return {};
  let bytes: number | null = null;
  if (typeof image.bufferView === "number") bytes = json.bufferViews?.[image.bufferView]?.byteLength ?? null;
  else if (typeof image.uri === "string" && image.uri.startsWith("data:")) {
    const b64 = image.uri.slice(image.uri.indexOf(",") + 1);
    bytes = Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  }
  return { mime: image.mimeType ?? null, bytes, name: image.name ?? null };
}

const rank = (slot: string) => {
  const i = SLOT_PROPS.findIndex(([, label]) => label === slot);
  return slot === "Metallic-roughness" ? 2 : i < 0 ? 99 : i;
};

const usableName = (n: string | null | undefined) => (n && !n.startsWith("data:") ? n : "");

/**
 * Every distinct image the materials use, with the slots that use it. Two Texture objects over one image count once; one material
 * showing the same image in two slots lists both slots. Base colour comes first, then the rest in slot order.
 */
export function listTextures(materials: readonly MaterialLike[], metaOf?: (texture: TextureLike) => TextureMeta | undefined): TextureEntry[] {
  const byImage = new Map<object, { texture: TextureLike; uses: SlotUse[]; seen: Set<string> }>();
  const seenMaterials = new Set<MaterialLike>();
  for (const material of materials) {
    if (seenMaterials.has(material)) continue;
    seenMaterials.add(material);
    const materialName = material.name?.trim() || "(unnamed material)";
    for (const { slot, texture } of materialSlots(material)) {
      const key = (texture.source as object | null | undefined) ?? texture;
      let hit = byImage.get(key);
      if (!hit) byImage.set(key, (hit = { texture, uses: [], seen: new Set() }));
      const sig = `${slot}::${materialName}`;
      if (hit.seen.has(sig)) continue; // a material cloned per mesh keeps one name
      hit.seen.add(sig);
      hit.uses.push({ material: materialName, slot });
    }
  }
  const entries = [...byImage.values()].map(({ texture, uses }, i): TextureEntry => {
    const meta = metaOf?.(texture) ?? {};
    const mime = meta.mime ?? texture.userData?.mimeType ?? (texture.isCompressedTexture ? "image/ktx2" : null);
    const { width, height } = imageSize(texture.image);
    const drawable = !texture.isCompressedTexture && !texture.isDataTexture && width > 0 && height > 0 && !!texture.image;
    return {
      id: `t${i}`,
      name: usableName(meta.name) || usableName(texture.name) || `Texture ${i + 1}`,
      width,
      height,
      mime,
      format: formatLabel(mime),
      bytes: meta.bytes ?? null,
      previewable: drawable,
      image: texture.image ?? null,
      colorSpace: texture.colorSpace || null,
      uses,
    };
  });
  const best = (e: TextureEntry) => Math.min(...e.uses.map((u) => rank(u.slot)));
  return entries.map((e, order) => ({ e, order })).sort((a, b) => best(a.e) - best(b.e) || a.order - b.order).map(({ e }) => e);
}

/** "Base colour · Body, Hull | Normal · Body" summary of an entry's uses: slots first, since that is what the person is looking for. */
export function summarizeUses(uses: readonly SlotUse[]): string {
  const bySlot = new Map<string, string[]>();
  for (const u of uses) bySlot.set(u.slot, [...(bySlot.get(u.slot) ?? []), u.material]);
  return [...bySlot].map(([slot, mats]) => `${slot} · ${mats.length > 2 ? `${mats.slice(0, 2).join(", ")} +${mats.length - 2}` : mats.join(", ")}`).join(" | ");
}

/** The one-line facts under a texture: "1024 × 1024 · PNG · 412 KB". */
export function describeTexture(e: Pick<TextureEntry, "width" | "height" | "format" | "bytes">): string {
  const dims = e.width && e.height ? `${e.width} × ${e.height}` : "size unknown";
  return [dims, e.format, formatBytes(e.bytes)].join(" · ");
}

export type Channel = "rgb" | "r" | "g" | "b" | "a";
export const CHANNELS: readonly { key: Channel; label: string; title: string }[] = [
  { key: "rgb", label: "RGB", title: "Colour, with transparency over the checker" },
  { key: "r", label: "R", title: "Red channel as grey" },
  { key: "g", label: "G", title: "Green channel as grey" },
  { key: "b", label: "B", title: "Blue channel as grey" },
  { key: "a", label: "A", title: "Alpha channel as grey (white = opaque)" },
];

/** RGBA pixels as the chosen channel shows them: RGB keeps colour and alpha; R, G, B and A become an opaque grey ramp of that channel. */
export function applyChannel(pixels: Uint8ClampedArray, channel: Channel): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels.length);
  if (channel === "rgb") {
    out.set(pixels);
    return out;
  }
  const at = channel === "r" ? 0 : channel === "g" ? 1 : channel === "b" ? 2 : 3;
  for (let i = 0; i < pixels.length; i += 4) {
    const v = pixels[i + at];
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = 255;
  }
  return out;
}

export type PanZoom = { scale: number; x: number; y: number };
export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 32;
export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** Scale at which the whole image fits the box (small images are enlarged, up to 8x, so a 64 px texture is not a dot). */
export function fitScale(imgW: number, imgH: number, boxW: number, boxH: number): number {
  if (!imgW || !imgH || !boxW || !boxH) return 1;
  return clampZoom(Math.min(boxW / imgW, boxH / imgH, 8));
}

/** The image centred in the box at a scale. */
export function centred(imgW: number, imgH: number, boxW: number, boxH: number, scale: number): PanZoom {
  return { scale, x: (boxW - imgW * scale) / 2, y: (boxH - imgH * scale) / 2 };
}

/** Zoom by a factor keeping the image point under (cx, cy) fixed, so the wheel zooms where the pointer is. */
export function zoomAt(view: PanZoom, factor: number, cx: number, cy: number): PanZoom {
  const scale = clampZoom(view.scale * factor);
  const k = scale / view.scale;
  return { scale, x: cx - (cx - view.x) * k, y: cy - (cy - view.y) * k };
}

/**
 * The part of an image that is on screen. `dest` is the visible rectangle in box pixels, `src` the same area in image pixels, so the
 * preview draws only that area at the box's own resolution: no full-size buffer, however big the texture or the zoom. Null when none shows.
 */
export function visibleRect(
  view: PanZoom, imgW: number, imgH: number, boxW: number, boxH: number,
): { sx: number; sy: number; sw: number; sh: number; dx: number; dy: number; dw: number; dh: number } | null {
  if (!(imgW > 0 && imgH > 0 && boxW > 0 && boxH > 0 && view.scale > 0)) return null;
  const x0 = Math.max(0, view.x);
  const y0 = Math.max(0, view.y);
  const x1 = Math.min(boxW, view.x + imgW * view.scale);
  const y1 = Math.min(boxH, view.y + imgH * view.scale);
  if (x1 <= x0 || y1 <= y0) return null;
  return {
    dx: x0, dy: y0, dw: x1 - x0, dh: y1 - y0,
    sx: (x0 - view.x) / view.scale, sy: (y0 - view.y) / view.scale, sw: (x1 - x0) / view.scale, sh: (y1 - y0) / view.scale,
  };
}

/**
 * The same entries with generic names, for a blind vote: texture, material and image names are written by the model under test and
 * could identify it. Numbers follow list order, so "Texture 3 · Base colour · Material 2" still tells two sides' structure apart.
 */
export function anonymizeEntries(entries: readonly TextureEntry[]): TextureEntry[] {
  const materials = new Map<string, number>();
  const materialLabel = (name: string) => {
    let n = materials.get(name);
    if (n === undefined) {
      n = materials.size + 1;
      materials.set(name, n);
    }
    return `Material ${n}`;
  };
  return entries.map((e, i) => ({ ...e, name: `Texture ${i + 1}`, uses: e.uses.map((u) => ({ slot: u.slot, material: materialLabel(u.material) })) }));
}
