// User intent: show a scene in about a second. Turns a scene URL (carrying the
// companion content keys as `w`/`x` params, added server-side) into an ordered
// progressive load plan: proxy, then full web GLB, then the raw GLB as last
// resort. Client-safe and pure; the fs side lives in sceneVariants.ts.

export type SceneSourceName = "raw" | "preview";
export type SceneVariant = "web" | "proxy";
/** Content keys of the companions the manifest vouches for (absent = not usable). */
export type SceneKeys = { web?: string; webPreview?: string; proxy?: string; proxyPreview?: string };

export type SceneStage = "proxy" | "full";
export type ScenePlanStep = { stage: SceneStage; url: string; kind: "proxy" | "web" | "raw" };

/**
 * Append the companion keys to a scene URL. A run without companions yields the
 * URL unchanged, so the viewer's plan is then just the raw GLB (today's behaviour).
 */
export function withSceneKeys(url: string, source: SceneSourceName, keys: SceneKeys): string {
  const params: string[] = [];
  const web = source === "preview" ? keys.webPreview : keys.web;
  if (web) params.push(`w=${web}`);
  // The proxy is of one source's file: never show the raw view a proxy of the bake (or the reverse).
  const proxy = source === "preview" ? keys.proxyPreview : keys.proxy;
  if (proxy) params.push(`x=${proxy}`);
  if (!params.length) return url;
  return url + (url.includes("?") ? "&" : "?") + params.join("&");
}

const KEY_RE = /^[0-9a-f]{16}$/;
/** Advert for the blind vote path: "try the companion" with no content-derived key. */
export const BLIND_ADVERT = "1";

/** Vote-path scene URL: identical for every run, so it identifies nothing (a missing companion 404s and falls back). */
export function withBlindAdvert(url: string): string {
  return url + (url.includes("?") ? "&" : "?") + `w=${BLIND_ADVERT}&x=${BLIND_ADVERT}`;
}

function variantUrl(rawUrl: string, variant: SceneVariant, key: string): string {
  const [path, query = ""] = rawUrl.split("?");
  const kept = query.split("&").filter((p) => p && !/^(w|x|variant|v)=/.test(p));
  kept.push(`variant=${variant}`);
  if (key !== BLIND_ADVERT) kept.push(`v=${key}`);
  return `${path}?${kept.join("&")}`;
}

/**
 * Ordered load steps for one selected scene URL. The last step is always the raw
 * GLB (with the key params stripped); earlier steps are companions, present only
 * when the URL advertises them. Order: proxy (fast), web (full), raw (fallback).
 * When there is no web companion the raw GLB is itself the "full" stage.
 */
export function sceneLoadPlan(url: string): ScenePlanStep[] {
  const [path, query = ""] = url.split("?");
  const params = query.split("&").filter(Boolean);
  const get = (name: string) => params.find((p) => p.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
  const w = get("w");
  const x = get("x");
  const rawParams = params.filter((p) => !/^(w|x|variant|v)=/.test(p));
  const rawUrl = rawParams.length ? `${path}?${rawParams.join("&")}` : path;
  const steps: ScenePlanStep[] = [];
  if (KEY_RE.test(x) || x === BLIND_ADVERT) steps.push({ stage: "proxy", kind: "proxy", url: variantUrl(rawUrl, "proxy", x) });
  if (KEY_RE.test(w) || w === BLIND_ADVERT) steps.push({ stage: "full", kind: "web", url: variantUrl(rawUrl, "web", w) });
  steps.push({ stage: "full", kind: "raw", url: rawUrl });
  return steps;
}
