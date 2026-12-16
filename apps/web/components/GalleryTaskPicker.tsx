"use client";
// User intent: the gallery's scene filter is the shared scene picker (previews, search, filters) that navigates on pick
// while preserving the compare-tray (cmpA/cmpB) params, so filtering scenes never drops a staged comparison.
import { useRouter } from "next/navigation";
import ScenePicker from "./ScenePicker";
import type { SceneEntry } from "@/lib/scenePicker";

export default function GalleryTaskPicker({
  scenes,
  hrefs,
  active,
  totalRuns,
}: {
  scenes: SceneEntry[];
  /** Destination per scene id ("all" = every scene); each already carries the preserved tray params. */
  hrefs: Record<string, string>;
  active: string;
  totalRuns: number;
}) {
  const router = useRouter();
  return (
    <ScenePicker
      scenes={scenes}
      value={active}
      all={{ runs: totalRuns }}
      ariaLabel="Filter by scene"
      onSelect={(id) => {
        const href = hrefs[id];
        if (href) router.push(href);
      }}
    />
  );
}
