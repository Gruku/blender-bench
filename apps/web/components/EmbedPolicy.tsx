"use client";
// User intent: the vote booth behaves slightly differently inside someone else's iframe (no video autoplay unless
// asked, no fullscreen modals that would be centred in a tall auto-sized frame, votes tagged as embed). One context
// carries that, so shared components stay unchanged outside the embed.
import { createContext, useContext } from "react";

export type EmbedPolicy = { embed: boolean; autoplay: boolean };

export const EmbedPolicyContext = createContext<EmbedPolicy>({ embed: false, autoplay: true });

export function useEmbedPolicy(): EmbedPolicy {
  return useContext(EmbedPolicyContext);
}
