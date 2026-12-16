import { contestantLabel } from "@/lib/contestantLabel";
import type { DimStanding } from "@/lib/dimensionStats";

/**
 * Compact "BY DIMENSION" section for the leaderboard (web-launch-017). Five mini
 * BT ladders — lighting, composition, modeling, materials, render — each fit from
 * that dimension's lens votes + chip verdicts. Sparse by design until votes
 * accumulate, so every table renders a graceful "no data yet". Server-rendered;
 * no client JS. Matches the Era-G (b8) dark chrome — no colored rails / shadows.
 */
export default function DimensionBoard({ boards }: { boards: DimStanding[] }) {
  const anyData = boards.some((b) => b.rows.length > 0);
  return (
    <div className="b8-dims">
      <div className="b8-charts-hd">
        <h2>By dimension</h2>
        <span className="sub">
          {anyData
            ? "separate Bradley–Terry fits from lens rounds + chip verdicts"
            : "lens rounds and chip verdicts feed these — none cast yet"}
        </span>
      </div>
      <div className="b8-dim-grid">
        {boards.map((b) => (
          <div key={b.key} className="b8-dim">
            <div className="b8-dim-hd">{b.label}</div>
            {b.rows.length === 0 ? (
              <div className="b8-dim-empty">no data yet</div>
            ) : (
              <table>
                <tbody>
                  {b.rows.map((row, i) => (
                    <tr key={row.contestant} className={row.provisional ? "prov" : undefined}>
                      <td className="b8-dim-rank">
                        {row.provisional ? <span className="b8-dim-prov">prov</span> : i + 1}
                      </td>
                      <td className="b8-dim-name">{contestantLabel(row.contestant)}</td>
                      <td className="r">{row.rating}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
