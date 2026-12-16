// User intent: a compare link built from a lineup change must never carry the old ?view=, because the view choice resets to AUTO for
// a new lineup; a reload would otherwise reopen the old view.
// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import CompareView, { type ContestantSlot, type SlotRun } from "./CompareView";

const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("./RunSlot", () => ({ default: ({ banner }: { banner?: React.ReactNode }) => <div>{banner}</div> }));
vi.mock("./ViewModeBar", () => ({ default: () => null }));
vi.mock("./ViewerSyncBar", () => ({ default: () => null }));
vi.mock("./ViewerSyncContext", () => ({ ViewerSyncProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("./ImageModal", () => ({ ImageModalProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
// The viewer is on 3D, as if the person had clicked it.
vi.mock("@/lib/useViewChoice", () => ({ useViewChoice: () => ["3d", vi.fn(), true] }));
vi.mock("@/lib/useAutoGroup", () => ({ useAutoGroup: () => () => undefined }));

const art = { glbSrc: null, renderUrl: null, frames: [], videoSrc: null, orbitVideoSrc: null, cameraSource: null, label: "x" };
const run = (id: string): SlotRun => ({ id, round: 1, artifacts: art, wlt: { w: 0, l: 0, t: 0 }, done: true, cost: null, durationS: null, toolCalls: null, promptVersion: "v1", mode: "full" });
const slot = (slug: string): ContestantSlot => ({ slug, label: slug.toUpperCase(), rank: null, rating: null, defaultIndex: 0, runs: [run(slug + "1")] });

const view = () => {
  const slots = [slot("alpha"), slot("beta")];
  return (
    <CompareView
      tasks={[{ id: "goldfish", title: "Goldfish", count: 4 }]}
      selectedTask="goldfish"
      options={["alpha", "beta", "gamma"].map((s) => ({ slug: s, label: s.toUpperCase(), runCount: 1 }))}
      slots={slots}
      pinnedWho={["alpha", "beta"]}
      randomPool={[]}
      sceneContestants={{}}
      promptVersions={[]}
      promptBreaking={[]}
      clipTasks={[]}
      clipIndex={[]}
    />
  );
};

beforeEach(() => replace.mockClear());
afterEach(cleanup);

describe("CompareView ?view= follows the subject", () => {
  it("adding a contestant (a new lineup) links without the old view", () => {
    render(view());
    const picker = screen.getAllByRole("combobox").find((s) => [...(s as HTMLSelectElement).options].some((o) => o.value === "gamma") && (s as HTMLSelectElement).value === "")!;
    fireEvent.change(picker, { target: { value: "gamma" } });
    expect(replace).toHaveBeenCalledTimes(1);
    const href = replace.mock.calls[0][0] as string;
    expect(href).toContain("who=alpha,beta,gamma");
    expect(href).not.toContain("view=");
  });
  it("removing a contestant links without the old view", () => {
    render(view());
    fireEvent.click(screen.getAllByRole("button", { name: "remove slot" })[0]);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls[0][0] as string).not.toContain("view=");
  });
});
