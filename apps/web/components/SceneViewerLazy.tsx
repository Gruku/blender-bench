"use client";
import dynamic from "next/dynamic";
import ViewerLoading from "./ViewerLoading";

/**
 * Client-only wrapper: three.js must not run during SSR/build, so the viewer is
 * loaded with `ssr: false`. Server components import THIS, not SceneViewer.
 */
const SceneViewerLazy = dynamic(() => import("./SceneViewer"), {
  ssr: false,
  loading: () => (
    <div className="viewer">
      <ViewerLoading />
    </div>
  ),
});

export default SceneViewerLazy;
