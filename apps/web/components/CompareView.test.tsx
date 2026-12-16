// @vitest-environment jsdom
// Verifies the sandbox prompt-version notice follows each slot's selected round (state lifted
// into CompareView) and is attributing: it names the contestant labels.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import CompareView, { type ContestantSlot, type SlotRun } from "./CompareView";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("./RunSlot", () => ({ default: ({ banner }: { banner?: React.ReactNode }) => <div>{banner}</div> }));
vi.mock("./ViewModeBar", () => ({ default: () => null }));
vi.mock("./ViewerSyncBar", () => ({ default: () => null }));
vi.mock("./ViewerSyncContext", () => ({ ViewerSyncProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("./ImageModal", () => ({ ImageModalProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/lib/useViewChoice", () => ({ useViewChoice: () => ["auto", vi.fn(), true] }));
vi.mock("@/lib/useAutoGroup", () => ({ useAutoGroup: () => () => undefined }));

const art = { glbSrc: null, renderUrl: null, frames: [], videoSrc: null, orbitVideoSrc: null, cameraSource: null, label: "x" };
const run = (id: string, round: number, promptVersion: string | null): SlotRun => ({
  id, round, artifacts: art, wlt: { w: 0, l: 0, t: 0 }, done: true, cost: null, durationS: null, toolCalls: null,
  promptVersion, mode: "full",
});
const slot = (slug: string, runs: SlotRun[], defaultIndex = 0): ContestantSlot => ({
  slug, label: slug.toUpperCase(), rank: null, rating: null, defaultIndex, runs,
});

const versions = [
  { version: "v1", prompt: "A single goldfish." },
  { version: "v2", prompt: "A goldfish wearing a crown." },
];

function view(slots: ContestantSlot[], promptBreaking: string[] = []) {
  return (
    <CompareView
      tasks={[{ id: "goldfish", title: "Goldfish", count: 4 }]}
      selectedTask="goldfish"
      options={slots.map((s) => ({ slug: s.slug, label: s.label, runCount: s.runs.length }))}
      slots={slots}
      pinnedWho={slots.map((s) => s.slug)}
      randomPool={[]}
      sceneContestants={{}}
      promptVersions={versions}
      promptBreaking={promptBreaking}
      clipTasks={[]}
      clipIndex={[]}
    />
  );
}

describe("CompareView prompt-version notice", () => {
  afterEach(cleanup);

  it("appears when the selected runs differ, follows the round selector, and names the contestants", () => {
    // alpha: latest round r2 on v2, older round r1 on v1; beta: single run on v2.
    const alpha = slot("alpha", [run("a2", 2, "v2"), run("a1", 1, "v1")]);
    const beta = slot("beta", [run("b1", 1, "v2")]);
    render(view([alpha, beta]));
    expect(screen.queryByTestId("prompt-version-notice")).toBeNull();
    fireEvent.change(screen.getAllByRole("combobox").find((s) => (s as HTMLSelectElement).value === "0" && !(s as HTMLSelectElement).disabled && s.textContent?.includes("latest"))!, {
      target: { value: "1" },
    });
    const notice = screen.getByTestId("prompt-version-notice");
    expect(notice.textContent).toContain("ALPHA · r1");
    expect(notice.textContent).toContain("BETA · r1");
    expect(notice.textContent).toContain("v1");
  });

  it("flags a BREAKING prompt change when the selected runs sit in different epochs, none when equal", () => {
    const alpha = slot("alpha", [run("a1", 1, "v1")]);
    const beta = slot("beta", [run("b1", 1, "v2")]);
    const { unmount } = render(view([alpha, beta], ["v2"]));
    expect(screen.getByTestId("prompt-version-notice").getAttribute("data-judgement")).toBe("breaking");
    unmount();
    render(view([slot("alpha", [run("a1", 1, "v2")]), slot("beta", [run("b1", 1, "v2")])], ["v2"]));
    expect(screen.queryByTestId("prompt-version-notice")).toBeNull();
  });
});
