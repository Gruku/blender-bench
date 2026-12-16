"use client";
import { useEffect, useRef } from "react";
import { ClipExporter, exportRenderComparison, type ClipSpec, type ClipFraming } from "@/lib/clipExport";
import { CLIP_FPS, frameCount, framePhase } from "@/lib/clipTiming";
import { findRun, panelSpecFrom, type ClipRunInfo, type ClipTaskMeta } from "@/lib/clipData";

/**
 * User intent: choosing a clip's framing must not cost a multi-minute GIF encode.
 *
 * Exposes `window.__benchClip` on /sandbox so the clip pipeline
 * (tools/clip-pipeline) can ask the page for single composited frames — the same
 * exporter, the same pixels, no encoder. Rendering the contact sheet HERE rather
 * than in the script keeps the pipeline dependency-free: the canvas that composes
 * it is already in the browser.
 *
 * Dev-only. It exists to drive the site from a script, and a production page has
 * no business carrying a scriptable handle to its own renderer.
 */
/** A 2- or 4-model clip, built the same way as a pair but for any model list. */
export type ClipAutomationClip = {
  task: string;
  models: string[];
  framing?: ClipFraming;
  zoom?: number;
};

export type ClipAutomationSpec = {
  task: string;
  a: string;
  b: string;
  framing?: ClipFraming;
};

declare global {
  interface Window {
    __benchClip?: {
      ready: true;
      /**
       * True once every live 3D pane on the page shows its FULL scene (not the
       * progressive proxy). The pipeline waits for it before reading pane views.
       * The exporter itself always loads the raw full-res GLBs, never a proxy.
       */
      scenesFull(): boolean;
      /** Why a pane will never reach full ("error" = no scene at all, "full-failed" = proxy only), else null. */
      sceneFailure(): string | null;
      /** One composited frame (PNG data URL) at phase `t` of the turntable. */
      snapshot(spec: ClipAutomationSpec, zoom: number, t?: number): Promise<string>;
      /** One PNG placing the same frame at each candidate zoom side by side. */
      contactSheet(spec: ClipAutomationSpec, zooms: number[], t?: number): Promise<string>;
      /** A whole clip (gif = animated, png = final renders) as a data URL; 2, 3, 4 or 5 models. */
      exportClip(clip: ClipAutomationClip, format: "gif" | "png"): Promise<string>;
      /**
       * Deterministic frame source for the pipeline's MP4/GIF (ffmpeg does the
       * encoding). beginClip loads the scene(s) and any animation videos; clipFrame(i)
       * draws frame i at phase i/frames and returns a JPEG (or PNG) data URL;
       * endClip frees everything. One clip at a time per page.
       */
      beginClip(clip: ClipAutomationClip): Promise<{ frames: number; fps: number; width: number; height: number; durationSec: number }>;
      clipFrame(i: number, format?: "jpeg" | "png", quality?: number): Promise<string>;
      endClip(): void;
    };
  }
}

export default function ClipAutomation({
  clipTasks,
  clipIndex,
}: {
  clipTasks: ClipTaskMeta[];
  clipIndex: ClipRunInfo[];
}) {
  // Read through refs so the handle is installed ONCE. These props are fresh
  // arrays on every server render, so effect deps on them would tear the handle
  // down and rebuild it mid-render — and a script calling in at that moment would
  // find `window.__benchClip` briefly undefined.
  const data = useRef({ clipTasks, clipIndex });
  data.current = { clipTasks, clipIndex };

  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;

    const specForModels = (task: string, models: string[], framing: ClipFraming, zoom: number): ClipSpec => {
      const { clipTasks, clipIndex } = data.current;
      const meta = clipTasks.find((t) => t.id === task);
      const infos = models.map((m) => findRun(clipIndex, task, m));
      const missing = models.filter((_, i) => !infos[i]);
      if (missing.length) throw new Error(`no ok run for ${missing.join(", ")} on ${task}`);
      return {
        title: meta?.title ?? task,
        prompt: meta?.prompt ?? "",
        reference: meta?.reference ?? null,
        panels: infos.map((i) => panelSpecFrom(i!)),
        framing,
        zoom,
      };
    };
    const specFor = (spec: ClipAutomationSpec, zoom: number): ClipSpec =>
      specForModels(spec.task, [spec.a, spec.b], spec.framing ?? "subject", zoom);

    const blobToDataUrl = (blob: Blob) =>
      new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error("could not read the encoded clip"));
        r.readAsDataURL(blob);
      });

    /** Composite one frame per zoom, reusing a single WebGL context. */
    const frames = async (spec: ClipAutomationSpec, zooms: number[], t: number): Promise<string[]> => {
      const exporter = new ClipExporter();
      try {
        const out: string[] = [];
        for (const zoom of zooms) {
          const clip = await exporter.prepare(specFor(spec, zoom), () => {});
          try {
            out.push(clip.snapshot(t));
          } finally {
            clip.dispose();
          }
        }
        return out;
      } finally {
        exporter.dispose();
      }
    };

    const loadImage = (src: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("frame failed to decode"));
        img.src = src;
      });

    // One live clip per page; the WebGL exporter is created lazily and kept for the page.
    let live: { exporter: ClipExporter; prepared: Awaited<ReturnType<ClipExporter["prepare"]>>; frames: number } | null = null;
    let sharedExporter: ClipExporter | null = null;
    const endClip = () => {
      live?.prepared.dispose();
      live = null;
    };

    window.__benchClip = {
      ready: true,
      sceneFailure: () => {
        const bad = [...document.querySelectorAll<HTMLElement>(".viewer[data-scene-stage]")].find(
          (v) => v.dataset.sceneStage === "error" || v.querySelector(".viewer-refine.err"),
        );
        return bad ? (bad.dataset.sceneStage === "error" ? "error" : "full-failed") : null;
      },
      scenesFull: () => {
        // No mounted viewers is "not loaded yet", never vacuously full.
        const viewers = [...document.querySelectorAll<HTMLElement>(".viewer[data-scene-stage]")];
        return viewers.length > 0 && viewers.every((v) => v.dataset.sceneStage === "full");
      },
      beginClip: async (clip) => {
        endClip();
        const spec = { ...specForModels(clip.task, clip.models, clip.framing ?? "subject", clip.zoom ?? 1), useVideo: true };
        sharedExporter ??= new ClipExporter();
        const prepared = await sharedExporter.prepare(spec, () => {});
        const frames = frameCount(prepared.durationSec, CLIP_FPS);
        live = { exporter: sharedExporter, prepared, frames };
        return { frames, fps: CLIP_FPS, width: prepared.width, height: prepared.height, durationSec: prepared.durationSec };
      },
      clipFrame: async (i, format = "jpeg", quality = 0.92) => {
        if (!live) throw new Error("clipFrame called with no clip begun");
        return live.prepared.frame(framePhase(i, live.frames), format, quality);
      },
      endClip,
      exportClip: async (clip, format) => {
        const spec = specForModels(clip.task, clip.models, clip.framing ?? "subject", clip.zoom ?? 1);
        if (format === "png") return blobToDataUrl(await exportRenderComparison(spec));
        const exporter = new ClipExporter();
        try {
          const prepared = await exporter.prepare(spec, () => {});
          try {
            return await blobToDataUrl(await prepared.encode("gif", () => {}));
          } finally {
            prepared.dispose();
          }
        } finally {
          exporter.dispose();
        }
      },
      snapshot: async (spec, zoom, t = 0) => (await frames(spec, [zoom], t))[0],
      contactSheet: async (spec, zooms, t = 0) => {
        if (!zooms.length) throw new Error("contactSheet needs at least one zoom");
        const images = await Promise.all((await frames(spec, zooms, t)).map(loadImage));
        // Half-scale tiles in a row, each captioned with its zoom — the sheet is
        // meant to be opened and eyeballed, so the label has to be in the pixels.
        const scale = 0.5;
        const capH = 44;
        const tileW = Math.round(images[0].width * scale);
        const tileH = Math.round(images[0].height * scale);
        const canvas = document.createElement("canvas");
        canvas.width = tileW * images.length;
        canvas.height = tileH + capH;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        images.forEach((img, i) => {
          ctx.drawImage(img, i * tileW, capH, tileW, tileH);
          ctx.fillStyle = "#ffb04a";
          ctx.font = '700 26px Consolas, "Courier New", monospace';
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(`${zooms[i]}×`, i * tileW + tileW / 2, capH / 2);
        });
        return canvas.toDataURL("image/png");
      },
    };
    return () => {
      endClip();
      sharedExporter?.dispose();
      delete window.__benchClip;
    };
  }, []);

  return null;
}
