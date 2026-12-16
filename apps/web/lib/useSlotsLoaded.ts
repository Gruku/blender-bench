"use client";
// User intent: the one-click vote strip (/gallery) may only take a vote once the voter has actually been able to look at
// both sides: both slots' media is on screen (full 3D scene, hero image, video frame) or the voter has touched the slot,
// with a time cap so a viewer that never finishes cannot lock voting.
import { useEffect, useState, type RefObject } from "react";

const POLL_MS = 300;
export const SLOTS_LOADED_CAP_MS = 10_000;

function visible(el: Element): boolean {
  return (el as HTMLElement).offsetParent !== null;
}

/** One slot is ready when everything visible in it has content: scene viewers at "full" (or errored), images decoded, videos holding a frame. */
export function slotLoaded(slot: Element): boolean {
  const viewers = [...slot.querySelectorAll<HTMLElement>(".viewer[data-scene-stage]")].filter(visible);
  if (viewers.some((v) => v.dataset.sceneStage !== "full" && v.dataset.sceneStage !== "error")) return false;
  const imgs = [...slot.querySelectorAll<HTMLImageElement>("img")].filter((i) => visible(i) && i.clientWidth >= 64);
  if (imgs.some((i) => !i.complete || i.naturalWidth === 0)) return false;
  const vids = [...slot.querySelectorAll<HTMLVideoElement>("video")].filter(visible);
  if (vids.some((v) => v.readyState < 2)) return false;
  return viewers.length + imgs.length + vids.length > 0;
}

/**
 * True once both `.run-slot`s under `rootRef` are loaded or touched. `key` identifies the pair; a new key starts over.
 * `enabled=false` (the normal booth) is always true.
 */
export function useSlotsLoaded(enabled: boolean, rootRef: RefObject<HTMLElement | null>, key: string): boolean {
  const [doneKey, setDoneKey] = useState("");
  useEffect(() => {
    if (!enabled) return;
    const root = rootRef.current;
    if (!root) return;
    const touched = new Set<Element>();
    const onDown = (e: Event) => {
      const slot = (e.target as Element | null)?.closest?.(".run-slot");
      if (slot) touched.add(slot);
    };
    root.addEventListener("pointerdown", onDown, true);
    const check = () => {
      const slots = [...root.querySelectorAll(".run-slot")];
      if (slots.length >= 2 && slots.every((s) => touched.has(s) || slotLoaded(s))) setDoneKey(key);
    };
    const poll = setInterval(check, POLL_MS);
    const cap = setTimeout(() => setDoneKey(key), SLOTS_LOADED_CAP_MS);
    check();
    return () => {
      root.removeEventListener("pointerdown", onDown, true);
      clearInterval(poll);
      clearTimeout(cap);
    };
  }, [enabled, rootRef, key]);
  return !enabled || doneKey === key;
}
