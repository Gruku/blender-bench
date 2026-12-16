// @vitest-environment jsdom
// User intent: pin the Task Studio animated-version section: a hint edit shows the composed brief, asks for BREAKING or COMPATIBLE
// before it can be saved, and sends hint/frames/opt-out with the judgement; a no-change save needs neither.
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import TaskEditor, { type EditorTask } from "./TaskEditor";
import type { AnimateInfo } from "@/lib/variantEdit";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const task: EditorTask = {
  id: "robot-arm", title: "Robot arm", category: "modeling", difficulty: 3, capture: "stills", status: "active", prompt: "build an arm",
  promptVersion: "v1", blocks: [], suite: "creative", brief: "", skill: "", default_view: "", deliverable: "",
};
const info = (over: Partial<AnimateInfo> = {}): AnimateInfo => ({
  reason: null,
  template: { kind: "animate", version: "v1", category: "animation", capture: "video", modes: ["full"], frames: 120, fps: 24, budgetToolCalls: 200, body: 'Animate "{base_title}".\n\n{hint_line}\n\n{frames} frames at {fps} fps.' },
  base: { id: "robot-arm", title: "Robot arm", status: "active", capture: "stills", extraHeaders: {} },
  version: "v1",
  saved: { enabled: true, hint: "", frames: "" },
  ...over,
});
const versions = [{ version: "v1", prompt: "build an arm", latest: true }];
const mount = (animate: AnimateInfo | null) => render(<TaskEditor initial={task} isNew={false} availableBlocks={[]} versions={versions} slot={null} assets={[]} animate={animate} />);
const hint = () => screen.getByPlaceholderText(/the arm picks up the cube/) as HTMLInputElement;

it("shows the composed brief and needs no judgement until the brief changes", () => {
  mount(info());
  const section = screen.getByTestId("animate-section");
  expect(section.textContent).toContain('Animate "Robot arm".');
  expect(section.textContent).toContain("120 frames at 24 fps");
  expect(screen.queryByTestId("animate-judgement")).toBeNull();
  expect((screen.getByRole("button", { name: /SAVE \(stays v1\)/ }) as HTMLButtonElement).disabled).toBe(false);
});

it("a hint edit updates the preview live, asks for the judgement, and blocks saving until it is made", () => {
  mount(info());
  fireEvent.change(hint(), { target: { value: "the arm picks up the cube" } });
  expect(screen.getByTestId("animate-section").textContent).toContain("What should move: the arm picks up the cube");
  expect(screen.getByTestId("animate-judgement").textContent).toMatch(/creates v2/);
  expect((screen.getByRole("button", { name: /SAVE/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByTestId("animate-save-blocked")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "COMPATIBLE" }));
  expect((screen.getByRole("button", { name: /SAVE/ }) as HTMLButtonElement).disabled).toBe(false);
});

it("sends hint, frames, opt-in and the judgement with the save", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, prompt_version: "v1" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  mount(info());
  fireEvent.change(hint(), { target: { value: "the arm waves" } });
  fireEvent.change(screen.getByPlaceholderText(/template default/), { target: { value: "96" } });
  fireEvent.click(screen.getByRole("button", { name: "BREAKING" }));
  fireEvent.click(screen.getByRole("button", { name: /SAVE/ }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(JSON.parse(String(init.body))).toMatchObject({ animate_hint: "the arm waves", animate_frames: "96", animate_enabled: true, variant_change: "breaking" });
});

it("opting out hides the inputs and the preview and needs no judgement", () => {
  mount(info());
  fireEvent.click(screen.getByLabelText(/Offer an animated version/));
  expect(screen.queryByPlaceholderText(/the arm picks up the cube/)).toBeNull();
  expect(screen.getByTestId("animate-section").textContent).toMatch(/No animated version is offered/);
  expect(screen.queryByTestId("animate-judgement")).toBeNull();
});

it("a task that cannot have one says why, and a title edit alone asks for the judgement", () => {
  const { unmount } = mount(info({ reason: "task 'robot-arm' is already animated" }));
  expect(screen.getByTestId("animate-section").textContent).toMatch(/None for this task: task 'robot-arm' is already animated/);
  unmount();
  mount(info());
  fireEvent.change(screen.getByDisplayValue("Robot arm"), { target: { value: "Robot arm mk2" } });
  expect(screen.getByTestId("animate-judgement")).toBeTruthy();
});

it("an edit while opted out still asks for the judgement, so re-enabling cannot revive old wording", () => {
  mount(info({ saved: { enabled: false, hint: "", frames: "" } }));
  expect(screen.queryByTestId("animate-judgement")).toBeNull();
  fireEvent.click(screen.getByLabelText(/Offer an animated version/));
  expect(screen.queryByTestId("animate-judgement")).toBeNull(); // re-enabling the same wording is not a change
  fireEvent.change(hint(), { target: { value: "the arm waves" } });
  expect(screen.getByTestId("animate-judgement")).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/Offer an animated version/)); // opt out again with the edited hint
  expect(screen.getByTestId("animate-judgement")).toBeTruthy();
});

it("a bad frame count is shown and the field only takes digits", () => {
  mount(info());
  fireEvent.change(screen.getByPlaceholderText(/template default/), { target: { value: "9x9999" } });
  expect((screen.getByPlaceholderText(/template default/) as HTMLInputElement).value).toBe("9999");
  expect(screen.getByTestId("animate-section").textContent).toMatch(/whole number from 1 to 1200/);
});
