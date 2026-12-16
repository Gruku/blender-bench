/** Shared loading shell for both the client-only import and GLB fetch phases.
 *  `progress` (0..1) shows a live percentage once the download reports one. */
export default function ViewerLoading({ progress = null }: { progress?: number | null }) {
  const pct = progress === null ? null : Math.round(progress * 100);
  return (
    <div className="viewer-msg viewer-loading" role="status" aria-live="polite">
      <span className="viewer-loader" aria-hidden="true">
        <i />
        <i />
      </span>
      <span className="viewer-loading-label">
        LOADING 3D VIEW{pct !== null ? ` ${pct}%` : ""}
        <span className="viewer-loading-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      </span>
    </div>
  );
}
