
/**
 * Below-fold "coming soon" section for the public launch: three planned
 * expansions, each clearly marked as not-yet-live. The source and support links live in the site footer. Static content — no live data.
 */

type Item = {
  title: string;
  tag: string;
  blurb: string;
  points: string[];
};

const ITEMS: Item[] = [
  {
    title: "Second Wave",
    tag: "TASK SUITE",
    blurb:
      "The current tasks ask: given a blank scene, can a model make something beautiful? " +
      "The Pipeline suite asks the question every production artist cares about — given " +
      "someone else's file and a concrete job, can it do real Blender work?",
    points: [
      "Retopology — clean quad mesh over a dense sculpt",
      "UV unwrapping + PBR texturing on an untextured prop",
      "Rigging — armature, weights, working deformation",
      "Rig animation — a looping walk cycle on a provided rig",
      "Scene cleanup — naming, hierarchy, orphan data",
    ],
  },
  {
    title: "3D Bench",
    tag: "SIBLING BENCH",
    blurb:
      "A sibling benchmark for the other ways models make 3D — no Blender required. " +
      "Same blind-vote format, pointed at code that draws.",
    points: [
      "three.js scene generation",
      "p5.js sketches + generative scenes",
      "Judged by the same pairwise human voting",
    ],
  },
  {
    title: "BYOK",
    tag: "RUN YOUR OWN",
    blurb:
      "Bring your own key. Point your own API key at a task and run a model through the " +
      "bench yourself, then drop the result into the arena.",
    points: [
      "Your key, your model, your run",
      "Any task in the library",
      "Results feed the same leaderboard",
    ],
  },
];

export default function Roadmap() {
  return (
    <div className="roadmap">
      <div className="hd">*** COMING SOON ***</div>
      <div className="roadmap-grid">
        {ITEMS.map((item) => (
          <div className="rm-card" key={item.title}>
            <h3>
              {item.title} <span className="soon">SOON</span>
            </h3>
            <div className="rm-tag">{item.tag}</div>
            <p>{item.blurb}</p>
            <ul className="rm-list">
              {item.points.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
