// User intent: the one place that draws the video download buttons (run page and Eval Lab run dialog), so both show
// MP4 and WEBM side by side and a missing MP4 is a disabled button that says why, never a dead link.
import type { DownloadLink } from "@/lib/runDownloads";

export default function VideoDownloadLinks({ links, className = "bl-btn" }: { links: DownloadLink[]; className?: string }) {
  return (
    <>
      {links.map((d) =>
        d.href ? (
          <a key={d.label} className={className} href={d.href} download={d.name} title={`Save ${d.name}`}>
            {d.label}
          </a>
        ) : (
          <button key={d.label} type="button" className={className} disabled title={d.reason} data-testid="download-unavailable">
            {d.label} <small className="dl-reason">({d.reason})</small>
          </button>
        ),
      )}
    </>
  );
}
