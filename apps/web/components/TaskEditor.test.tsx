// @vitest-environment jsdom
// User intent: Task Studio must show and edit a task's declared default_view (auto / 3d / 2d).
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
import TaskEditor, { type EditorTask } from "./TaskEditor";

afterEach(cleanup);

const initial: EditorTask = {
  id: "tt", title: "T", category: "scene", difficulty: 2, capture: "stills", status: "active",
  prompt: "p", promptVersion: "v1", blocks: [], suite: "creative", brief: "", skill: "", default_view: "2d", deliverable: "",
};

it("shows the declared default view and lets it change", () => {
  render(<TaskEditor initial={initial} isNew={false} availableBlocks={[]} versions={[]} slot={null} assets={[]} />);
  const select = screen.getByText("default view").parentElement!.querySelector("select")!;
  expect(select.value).toBe("2d");
  fireEvent.change(select, { target: { value: "" } });
  expect(select.value).toBe("");
});

it("posts the chosen default_view in the save payload", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ prompt_version: "v1" }) });
  vi.stubGlobal("fetch", fetchMock);
  render(<TaskEditor initial={initial} isNew={false} availableBlocks={[]} versions={[]} slot={null} assets={[]} />);
  const select = screen.getByText("default view").parentElement!.querySelector("select")!;
  fireEvent.change(select, { target: { value: "3d" } });
  fireEvent.click(screen.getByRole("button", { name: /save \(stays v1\)/i }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).default_view).toBe("3d");
  vi.unstubAllGlobals();
});

it("shows the deliverable (blank = scene) and posts the chosen one in the save payload", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ prompt_version: "v1" }) });
  vi.stubGlobal("fetch", fetchMock);
  render(<TaskEditor initial={initial} isNew={false} availableBlocks={[]} versions={[]} slot={null} assets={[]} />);
  const select = screen.getByText("deliverable").parentElement!.querySelector("select")!;
  expect(select.value).toBe("");
  fireEvent.change(select, { target: { value: "glb" } });
  fireEvent.click(screen.getByRole("button", { name: /save \(stays v1\)/i }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).deliverable).toBe("glb");
  vi.unstubAllGlobals();
});

it("forces a BREAKING or COMPATIBLE choice (no default) when the prompt changed, and posts it", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ prompt_version: "v2" }) });
  vi.stubGlobal("fetch", fetchMock);
  render(<TaskEditor initial={initial} isNew={false} availableBlocks={[]} versions={[]} slot={null} assets={[]} />);
  expect(screen.queryByRole("button", { name: /breaking/i })).toBeNull();
  fireEvent.change(document.querySelector("textarea")!, { target: { value: "p changed" } });
  expect(screen.queryByRole("button", { name: /save \(stays/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /^✓ create v2$/i })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /create v2 · breaking/i }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).prompt_change).toBe("breaking");
  expect(screen.getByRole("button", { name: /create v2 · compatible/i })).toBeTruthy();
  vi.unstubAllGlobals();
});
