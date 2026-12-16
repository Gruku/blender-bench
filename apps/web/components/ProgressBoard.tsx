// User intent: show whether a model that builds well also animates its own scene well. The Animation board is its own vote
// pool, so only ranks among contestants rated on both boards are compared (raw ratings are each anchored to 1500).
import { contestantLabel } from "@/lib/contestantLabel";
import type { RankShift } from "@/lib/modelProgress";
import { VOTE_FLOOR } from "@/lib/voteFloor";

const change = (s: number) => (s === 0 ? "same" : s > 0 ? `▲ ${s}` : `▼ ${-s}`);

export default function ProgressBoard({ shifts, animationVotes }: { shifts: RankShift[]; animationVotes: number }) {
  return (
    <div className="b8-charts" data-testid="progress-board">
      <div className="b8-charts-hd">
        <h2>Building vs animating</h2>
        <span className="sub">
          each model&apos;s place on the scene board against its place animating its own finished scene (animation board)
        </span>
      </div>
      {shifts.length === 0 ? (
        <div className="b8-note">
          {animationVotes === 0
            ? "No votes on animated versions yet. This table fills in once models that have been voted on for their scenes are also voted on for animating them."
            : "No model is rated on both boards yet."}
        </div>
      ) : (
        <div className="b8-list">
          <table>
            <tbody>
              <tr>
                <th>Contestant</th>
                <th className="r">Scene rank</th>
                <th className="r">Animation rank</th>
                <th className="r">Change</th>
              </tr>
              {shifts.map((s) => (
                <tr key={s.contestant} className={s.provisional ? "prov" : undefined}>
                  <td>{contestantLabel(s.contestant)}</td>
                  <td className="r">{s.sceneRank}</td>
                  <td className="r">{s.animationRank}</td>
                  <td className="r">{change(s.shift)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="b8-note">
            Ranks are among the {shifts.length} models rated on both boards. A prov row has fewer than {VOTE_FLOOR} decisive votes on one of them.
          </div>
        </div>
      )}
    </div>
  );
}
