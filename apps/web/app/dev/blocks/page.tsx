import Link from "next/link";
import { notFound } from "next/navigation";
import Masthead from "@/components/Masthead";
import SiteFooter from "@/components/SiteFooter";
import { listBlocks } from "@/lib/tasksData";

export const dynamic = "force-dynamic";
export const metadata = { title: "Blender-Bench — block library [DEV]" };

export default function DevBlocks() {
  if (process.env.BENCH_DEV !== "1") notFound();
  const blocks = listBlocks();

  return (
    <>
      <div className="page">
        <Masthead active="tx" />
      </div>

      <div className="sec">
        <div className="bench-wrap">
          <div className="bench-scroll">
            <div className="bl-frame">
              <div className="bl-title">
                <span className="lamp" aria-hidden="true"></span> Blender-Bench — block library [DEV]
              </div>
              <div className="bl-app">
                <div className="bl-hdr">
                  <span className="brand">Blender-Bench V1.0</span>
                  <span className="stats">reusable prompt blocks (_blocks/)</span>
                </div>
                <div className="bl-vp">
                  <table>
                    <tbody>
                      <tr>
                        <th>ID</th>
                        <th>TITLE</th>
                        <th>VERSION</th>
                        <th>SCOPE</th>
                        <th>DEFAULT POS</th>
                      </tr>
                      {blocks.length === 0 ? (
                        <tr>
                          <td colSpan={5}>&gt; no blocks authored yet</td>
                        </tr>
                      ) : (
                        blocks.map((block) => (
                          <tr key={block.id}>
                            <td>
                              <Link href={`/dev/blocks/${block.id}`}>{block.id}</Link>
                            </td>
                            <td>{block.title}</td>
                            <td>{block.version}</td>
                            <td>{block.scope}</td>
                            <td>{block.defaultPosition}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="bl-bw">
                  <Link className="bl-btn hot" href="/dev/blocks/new">
                    + NEW BLOCK
                  </Link>
                  <Link className="bl-btn" href="/dev/system-prompt">
                    SYSTEM PROMPT
                  </Link>
                  <span className="spacer"></span>
                  <Link className="bl-btn" href="/dev/tasks">
                    TASK WORKSHOP
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="page">
        <SiteFooter />
      </div>
    </>
  );
}
