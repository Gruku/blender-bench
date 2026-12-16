// User intent: render transcript text readably in both the CRT run log and the full call inspector —
// real code/text blocks, long ones collapsed with a size note, errors styled, privacy placeholders as pills.
// No hooks and no "use client": usable from server and client components alike.
import {
  cutNote, isLongBlock, previewLine, sizeNote, splitPlaceholders,
  type DisplayBlock,
} from "@/lib/transcriptDisplay";

/** Text with the sanitizer's placeholders shown as muted pills (no HTML injection: React text nodes only). */
export function PlaceholderText({ text }: { text: string }) {
  return (
    <>
      {splitPlaceholders(text).map((piece, index) =>
        piece.kind === "placeholder"
          ? <span key={index} className="redacted-pill" title="removed for privacy">{piece.text}</span>
          : piece.text)}
    </>
  );
}

/**
 * One decoded block: short ones inline, long ones in a <details> that starts closed
 * with "N lines · X KB - show all". `cutHint` says where the rest of a cut block lives.
 */
export function TranscriptBlockView({ block, onCopy, cutHint }: {
  block: DisplayBlock;
  onCopy?: (text: string) => void;
  cutHint?: string;
}) {
  const long = isLongBlock(block.text);
  const className = `tb tb-${block.kind}${block.error ? " tb-error" : ""}`;
  const body = (
    <pre><code><PlaceholderText text={block.text} /></code></pre>
  );
  const note = block.cut ? (
    <div className="tb-cut">{cutNote(block.cut)}{cutHint ? ` — ${cutHint}` : ""}</div>
  ) : null;
  const copy = onCopy ? (
    <button type="button" className="tb-copy" onClick={() => onCopy(block.text)}>COPY</button>
  ) : null;
  if (long) {
    return (
      <details className={`${className} tb-long`}>
        <summary>
          {block.label && <span className="tb-label">{block.label}</span>}
          <span className="tb-size">{sizeNote(block.text)}</span>
          <span className="tb-toggle"><span className="tb-show">show all</span><span className="tb-hide">hide</span></span>
          <span className="tb-preview"><PlaceholderText text={previewLine(block.text)} /></span>
        </summary>
        {copy && <div className="tb-hd">{copy}</div>}
        {body}
        {note}
      </details>
    );
  }
  return (
    <div className={className}>
      {(block.label || copy) && (
        <div className="tb-hd">
          {block.label && <span className="tb-label">{block.label}</span>}
          {copy}
        </div>
      )}
      {body}
      {note}
    </div>
  );
}
