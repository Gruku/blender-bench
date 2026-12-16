// User intent: on a phone a viewport shows the scene, not a wall of switches: its controls sit behind this one button.
// Shown only at phone width (bench.css); the viewport it sits in carries data-tools="open" while the controls are out.
export default function ViewerToolsToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={open ? "viewer-tools-toggle bl-btn on" : "viewer-tools-toggle bl-btn"} aria-expanded={open} onClick={onToggle}>
      {open ? "✕ CLOSE" : "⚙ CONTROLS"}
    </button>
  );
}
