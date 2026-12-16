"use client";
// User intent: voters judging a reference-based task must see the reference image(s);
// click enlarges via the shared image modal. Same URLs for both blind slots.
import { useImageModal } from "./ImageModal";

export default function TaskReferences({ urls }: { urls: string[] }) {
  const { open } = useImageModal();
  if (urls.length === 0) return null;
  return (
    <div className="task-refs" aria-label="reference images">
      <span className="task-refs-lbl">REFERENCE</span>
      {urls.map((src, i) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={src}
          className="task-ref-img zoomable"
          src={src}
          alt={`reference ${i + 1}`}
          loading="lazy"
          onClick={() => open(src, `reference ${i + 1}`)}
          title="click to enlarge"
        />
      ))}
    </div>
  );
}
