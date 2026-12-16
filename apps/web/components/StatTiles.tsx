/**
 * A row of prominent stat tiles — a big number with a small caption — used to
 * give cost / duration / tool-call metrics real visual weight across the run
 * detail page, the compare panels, and the run log. Presentational and free of
 * server-only imports so it renders in both server and client component trees.
 *
 * `tone` selects the palette for the surrounding chrome: "a" = Era-A grey
 * (run detail), "dark" = the compare banner, "crt" = the green run-log terminal.
 */
export type Stat = { label: string; value: string; accent?: boolean };

export default function StatTiles({
  stats,
  tone = "a",
}: {
  stats: Stat[];
  tone?: "a" | "dark" | "crt";
}) {
  return (
    <div className={`stat-tiles st-${tone}`}>
      {stats.map((s) => (
        <div className="stat-tile" key={s.label}>
          <b className={s.accent ? "accent" : undefined}>{s.value}</b>
          <span>{s.label}</span>
        </div>
      ))}
    </div>
  );
}
