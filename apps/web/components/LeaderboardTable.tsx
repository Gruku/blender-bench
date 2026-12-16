// User intent: the leaderboard's main reading, a table whose rating column shows the number, how sure it is (+/-) and a
// whisker on one shared axis, so overlapping models read as ties at a glance instead of a false strict order.
import Link from "next/link";
import { modelHref } from "@/lib/modelPage";
import { contestantLabel, providerColor, providerForContestant } from "@/lib/contestantLabel";
import { domainPct, halfWidth, type RatingInterval } from "@/lib/ratingIntervals";
import type { StandingRow } from "@/lib/standings";

export type BoardRow = StandingRow & { interval: RatingInterval | null; compare: string | null };

export default function LeaderboardTable({ rows, domain }: { rows: BoardRow[]; domain: [number, number] }) {
  const midPct = domain[0] < 1500 && 1500 < domain[1] ? domainPct(1500, domain) : null;
  return (
    <div className="b8-list b8-board">
      <table>
        <tbody>
          <tr>
            <th>Rank</th>
            <th>Contestant</th>
            <th className="r">Rating</th>
            <th className="b8-iv-th">
              <span className="b8-iv-axis">
                <span>{domain[0]}</span>
                <span>90% interval</span>
                <span>{domain[1]}</span>
              </span>
            </th>
            <th className="r">Votes</th>
            <th className="r hide-sm">Runs</th>
            <th className="r hide-sm">Done %</th>
            <th className="r hide-sm">Success %</th>
            <th className="r hide-sm">Avg $</th>
            <th className="r hide-sm">Avg calls</th>
            <th className="r hide-sm">Avg time</th>
          </tr>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={11}>no runs on disk — bench idle</td>
            </tr>
          ) : (
            rows.map((row, i) => {
              const color = providerColor(providerForContestant(row.contestant));
              return (
                <tr key={row.contestant} className={row.provisional ? "prov" : undefined}>
                  <td>{row.provisional ? <span className="b8-prov">prov</span> : i + 1}</td>
                  <td className="b8-name">
                    <Link href={modelHref(row.contestant)} title="Every run of this model">{contestantLabel(row.contestant)}</Link>
                    {row.compare && (
                      <Link className="b8-cmp" href={row.compare}>
                        compare &rarr;
                      </Link>
                    )}
                  </td>
                  <td className="r">
                    {row.rating === null ? (
                      <span className="elo-dash">—</span>
                    ) : (
                      <>
                        <span className="elo-n">{row.rating}</span>
                        {row.interval && <span className="b8-pm"> ±{halfWidth(row.interval)}</span>}
                      </>
                    )}
                  </td>
                  <td className="b8-iv-td">
                    {row.rating !== null && (
                      <span
                        className="b8-iv"
                        role="img"
                        aria-label={
                          row.interval
                            ? `rating ${row.rating}, 90% interval ${row.interval.lo} to ${row.interval.hi}`
                            : `rating ${row.rating}, interval not available yet`
                        }
                      >
                        {midPct !== null && <span className="b8-iv-mid" style={{ left: `${midPct}%` }} />}
                        {row.interval && (
                          <span
                            className="b8-iv-whisk"
                            style={{
                              left: `${domainPct(row.interval.lo, domain)}%`,
                              width: `${domainPct(row.interval.hi, domain) - domainPct(row.interval.lo, domain)}%`,
                            }}
                          />
                        )}
                        <span className="b8-iv-dot" style={{ left: `${domainPct(row.rating, domain)}%`, backgroundColor: color }} />
                      </span>
                    )}
                  </td>
                  <td className="r">{row.votes}</td>
                  <td className="r hide-sm">{row.runs}</td>
                  <td className="r hide-sm">{Math.round(row.doneRate * 100)}</td>
                  <td className="r hide-sm">{Math.round(row.completionRate * 100)}</td>
                  <td className="r hide-sm">{row.avgCost === null ? "—" : `$${row.avgCost.toFixed(2)}`}</td>
                  <td className="r hide-sm">{row.avgCalls === null ? "—" : Math.round(row.avgCalls)}</td>
                  <td className="r hide-sm">{row.avgDurationS === null ? "—" : `${Math.round(row.avgDurationS)}s`}</td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
