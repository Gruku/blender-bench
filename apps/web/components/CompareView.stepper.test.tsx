// @vitest-environment jsdom
// User intent: Sandbox PREV / NEXT step through scenes in the picker's default order (most runs, then id), not in whatever
// order the server happened to list them, so the steppers and the picker's first screen agree.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import CompareView from "./CompareView";
import type { SceneEntry } from "@/lib/scenePicker";

const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("./RunSlot", () => ({ default: () => null }));
vi.mock("./ViewModeBar", () => ({ default: () => null }));
vi.mock("./ViewerSyncBar", () => ({ default: () => null }));
vi.mock("./ViewerSyncContext", () => ({ ViewerSyncProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("./ImageModal", () => ({ ImageModalProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/lib/useViewChoice", () => ({ useViewChoice: () => ["auto", vi.fn(), true] }));
vi.mock("@/lib/useAutoGroup", () => ({ useAutoGroup: () => () => undefined }));

afterEach(() => { cleanup(); replace.mockClear(); });

const e = (id: string, runs: number, over: Partial<SceneEntry> = {}): SceneEntry => ({
  id, title: id, category: "props", runs, status: "active", animated: false, deliverable: "scene", thumb: null, lqip: null, newest: "", ...over,
});
// Server (run storage) order: c, a, internal, b. Expected stepping order: a (5), b (5), c (1); the internal scene is skipped.
const scenes = [e("c", 1), e("a", 5), e("old", 50, { status: "archived" }), e("b", 5)];

function view(selected: string) {
  return (
    <CompareView
      tasks={scenes.map((s) => ({ id: s.id, title: s.title, count: s.runs }))}
      scenes={scenes}
      selectedTask={selected}
      options={[]}
      slots={[]}
      pinnedWho={[]}
      randomPool={[]}
      sceneContestants={{}}
      clipTasks={[]}
      clipIndex={[]}
    />
  );
}

describe("CompareView scene steppers", () => {
  it("NEXT and PREV walk most-runs-then-id, wrap, and skip internal scenes", () => {
    render(view("a"));
    fireEvent.click(screen.getByRole("button", { name: "next scene" }));
    expect(replace.mock.calls.at(-1)?.[0]).toContain("task=b");
    cleanup();
    render(view("c"));
    fireEvent.click(screen.getByRole("button", { name: "next scene" }));
    expect(replace.mock.calls.at(-1)?.[0]).toContain("task=a");
    cleanup();
    render(view("a"));
    fireEvent.click(screen.getByRole("button", { name: "previous scene" }));
    expect(replace.mock.calls.at(-1)?.[0]).toContain("task=c");
  });
});
