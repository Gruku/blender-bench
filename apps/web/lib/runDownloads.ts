// User intent: the DOWNLOAD VIDEO / DOWNLOAD ORBIT buttons (Eval Lab run detail and the site run page) save a run's
// videos under a readable name (<task>__<model>__rN__animation.webm) instead of "animation.webm". One helper owns the
// name (the same idea as the harness's share_filename) and the ?download=1 flag the serving routes turn into
// Content-Disposition: attachment, so every download button and both routes agree.

/** <task>__<model>__rN: the run id without its trailing timestamp (ids with three or fewer parts are kept whole). */
export function runBaseName(runId: string): string {
  const parts = runId.split("__");
  return (parts.length > 3 ? parts.slice(0, -1) : parts).join("__");
}

/** Name a render/media file is saved under: animation.webm of run A -> <task>__<model>__rN__animation.webm. */
export function renderDownloadName(runId: string, file: string): string {
  return `${runBaseName(runId)}__${file}`;
}

/** Content-Disposition value for an attachment, safe for any file name (ASCII fallback plus the UTF-8 form). */
export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** The same URL asking the serving route for an attachment (keeps existing query parameters). */
export function withDownloadFlag(url: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}download=1`;
}

/** `href` null = a disabled button: the file is not there, and `reason` says why. Never a dead link. */
export type DownloadLink = { label: string; href: string | null; name: string; reason?: string };

const baseFile = (url: string) => decodeURIComponent((url.split("?")[0].split("/").pop() ?? "").trim());

export const MP4_MISSING_REASON = "MP4 not made yet";

export type VideoUrls = {
  /** Authored animation (.webm) and its .mp4 twin. */
  video?: string | null;
  videoMp4?: string | null;
  /** Orbit turntable (.webm) and its .mp4 twin. */
  orbit?: string | null;
  orbitMp4?: string | null;
};

/**
 * The video buttons a run has, MP4 first (it plays everywhere) then WEBM, for DOWNLOAD VIDEO (authored animation) and
 * DOWNLOAD ORBIT, only for the videos that exist. A video whose .mp4 twin is missing still lists its MP4 button,
 * disabled with the reason, so nobody hunts for it or hits a dead link.
 */
export function videoDownloads(runId: string, urls: VideoUrls): DownloadLink[] {
  const make = (label: string, webm: string | null | undefined, mp4: string | null | undefined): DownloadLink[] => {
    const webmFile = webm ? baseFile(webm) : "";
    if (!webm || !webmFile) return [];
    const mp4File = mp4 ? baseFile(mp4) : "";
    return [
      mp4 && mp4File
        ? { label: `${label} .MP4`, href: withDownloadFlag(mp4), name: renderDownloadName(runId, mp4File) }
        : { label: `${label} .MP4`, href: null, name: renderDownloadName(runId, webmFile.replace(/\.webm$/i, ".mp4")), reason: MP4_MISSING_REASON },
      { label: `${label} .WEBM`, href: withDownloadFlag(webm), name: renderDownloadName(runId, webmFile) },
    ];
  };
  return [...make("DOWNLOAD VIDEO", urls.video, urls.videoMp4), ...make("DOWNLOAD ORBIT", urls.orbit, urls.orbitMp4)];
}
