import { contestantLabel } from "@/lib/contestantLabel";
import { MODE_LABELS, RUN_MODES, type RunMode } from "@/lib/modes";
import type { MixedRow } from "@/lib/modeStandings";

/** Side-by-side ratings for each contestant's mode-specific mixed-ladder entry. */
export default function MixedModeBoard({ rows }: { rows: MixedRow[] }) {
  const byContestant = new Map<string, Map<RunMode, MixedRow>>();
  for (const row of rows) {
    let modes = byContestant.get(row.contestant);
    if (!modes) {
      modes = new Map();
      byContestant.set(row.contestant, modes);
    }
    modes.set(row.mode, row);
  }
  if (byContestant.size === 0) return null;

  return (
    <div className="b8-charts">
      <div className="b8-charts-hd">
        <h2>Modes compared</h2>
        <span className="sub">each contestant&apos;s ratings across run modes (mixed ladder)</span>
      </div>
      <div className="b8-list">
        <table>
          <tbody>
            <tr>
              <th>Contestant</th>
              {RUN_MODES.map((mode) => (
                <th className="r" key={mode}>{MODE_LABELS[mode]}</th>
              ))}
            </tr>
            {Array.from(byContestant, ([contestant, modes]) => (
              <tr key={contestant}>
                <td>{contestantLabel(contestant)}</td>
                {RUN_MODES.map((mode) => {
                  const row = modes.get(mode);
                  return (
                    <td className="r" key={mode}>
                      {row?.rating == null ? <span className="elo-dash">—</span> : row.rating}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
