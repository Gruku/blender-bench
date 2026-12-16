import { glowEnvelope, revealSoftness } from "./splatReveal";

// Encore shot 394, retimed to finish as soon as the wave reaches the sky.
// The camera stays under viewer control. Radius is measured in hero distances.
export const SHOWCASE_MS = 2600;
const LOADING_MS = 2600;
const FINISH_MS = 1550;

/** After the preview, only the light moves. Never mask already-visible geometry. */
export function detailWave(elapsed: number, sinceFull: number | null, heroDist: number) {
  const final = sinceFull !== null;
  const p = final ? sinceFull / FINISH_MS : (elapsed % LOADING_MS) / LOADING_MS;
  if (p >= 1) return null;
  // Ease the front into the subject and accelerate through the distant scenery.
  const radius = heroDist * (0.32 * p + 1.38 * p * p * p);
  const envelope = Math.min(1, p / 0.12, (1 - p) / 0.28);
  return {
    radius, amount: (final ? 0.8 : 0.16) * envelope,
    width: heroDist * (final ? 0.026 : 0.045), trail: heroDist * (final ? 0.08 : 0.11),
  };
}
const keys = [
  // shot time, radius, poster opacity, edge softness multiplier
  [0, 0, 1, 1],
  // Keep the poster visible longer while the interactive viewer streams finer LODs.
  [0.075, 0.027, 0.95, 0.85],
  [0.145, 0.102, 0.72, 0.76],
  [0.235, 0.162, 0.49, 0.7],
  [0.32, 0.244, 0.24, 0.66],
  [0.436, 0.39, 0, 0.65],
  [0.49, 0.61, 0, 0.75],
  [0.528, 1.3, 0, 1],
] as const;

export function showcaseFrame(progress: number, heroDist: number, extent: number) {
  const t = Math.max(0, Math.min(1, progress)) * 0.55;
  const i = keys.findIndex(k => k[0] > t);
  const a = keys[i < 0 ? keys.length - 1 : i - 1];
  const b = i < 0 ? [0.55, extent / heroDist, 0, 1] : keys[i];
  const u = (t - a[0]) / (b[0] - a[0]);
  const mix = (j: number) => a[j] + (b[j] - a[j]) * u;
  const ratio = mix(1);
  const radius = ratio * heroDist;
  return {
    radius, softness: revealSoftness(radius) * mix(3), poster: mix(2),
    amount: 1.6 * glowEnvelope(ratio / 1.8), width: 0.026 * heroDist, trail: 0.08 * heroDist,
  };
}
