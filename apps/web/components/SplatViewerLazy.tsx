"use client";
// User intent: keep the splat engine out of every page that never opens SPLAT: this wrapper is the only thing
// RunSlot imports. SplatViewer itself holds no static playcanvas import (the engine is import()ed inside its
// effect), so it may render on the server: the poster and its inline LQIP are then part of the first HTML.
import dynamic from "next/dynamic";
import ViewerLoading from "./ViewerLoading";

const SplatViewerLazy = dynamic(() => import("./SplatViewer"), {
  loading: () => (
    <div className="viewer">
      <ViewerLoading />
    </div>
  ),
});

export default SplatViewerLazy;
