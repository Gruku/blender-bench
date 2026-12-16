"use client";
// User intent: wrap the vote booth for use inside a portfolio iframe: theme, embed policy, and the height postMessage
// that lets the host auto-size the frame (documented on /embed).
import { useEffect, useRef, type ReactNode } from "react";
import { EmbedPolicyContext } from "./EmbedPolicy";
import { startHeightReporter } from "@/lib/embedClient";
import type { EmbedParams } from "@/lib/embed";

export default function EmbedFrame({ params, children }: { params: EmbedParams; children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => (rootRef.current ? startHeightReporter(rootRef.current, params.id) : undefined), [params.id]);
  return (
    <EmbedPolicyContext.Provider value={{ embed: true, autoplay: params.autoplay }}>
      <div ref={rootRef} className="embed-root" data-theme={params.theme} data-compact={params.compact ? "1" : "0"}>
        {children}
      </div>
    </EmbedPolicyContext.Provider>
  );
}
