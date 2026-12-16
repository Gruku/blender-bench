// @vitest-environment jsdom
// User intent: pin the shared-template editor: it names which animated versions an edit changes before it is saved, requires the
// judgement only when some change, and sends it with the body.
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import VariantTemplateEditor, { type TemplateSample } from "./VariantTemplateEditor";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const template = { kind: "animate" as const, version: "v1", category: "animation", capture: "video", modes: ["full"], frames: 120, fps: 24, budgetToolCalls: 200, body: 'Animate "{base_title}".\n\n{hint_line}\n\n{frames} frames at {fps} fps.' };
const samples: TemplateSample[] = [
  { id: "arm", title: "Arm", extraHeaders: { animate_hint: '"it waves"' }, hint: "it waves", version: "v2" },
  { id: "box", title: "Box", extraHeaders: {}, hint: null, version: "v1" },
];
const body = () => screen.getByLabelText("Template body") as HTMLTextAreaElement;

it("an untouched template has nothing to save", () => {
  render(<VariantTemplateEditor template={template} samples={samples} />);
  expect(screen.getByTestId("template-impact").textContent).toMatch(/No edits yet. 2 tasks/);
  expect((screen.getByRole("button", { name: /SAVE \(no version change\)/ }) as HTMLButtonElement).disabled).toBe(true);
});

it("a whitespace-only edit changes no version and needs no judgement", () => {
  render(<VariantTemplateEditor template={template} samples={samples} />);
  fireEvent.change(body(), { target: { value: template.body.replace("{fps} fps", "{fps}  fps") } });
  expect(screen.getByTestId("template-impact").textContent).toMatch(/changes no animated version/);
  expect((screen.getByRole("button", { name: /SAVE \(no version change\)/ }) as HTMLButtonElement).disabled).toBe(false);
});

it("a meaning edit names the versions it moves and sends the judgement", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, changed: [{ id: "arm~animate" }, { id: "box~animate" }] }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  render(<VariantTemplateEditor template={template} samples={samples} />);
  fireEvent.change(body(), { target: { value: template.body.replace("Animate", "Bring to life") } });
  const impact = screen.getByTestId("template-impact").textContent ?? "";
  expect(impact).toMatch(/2 of 2/);
  expect(impact).toContain("arm~animate v2→v3");
  expect(impact).toContain("box~animate v1→v2");
  expect((screen.getByRole("button", { name: /CREATE NEW VERSION OF 2/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "BREAKING" }));
  fireEvent.click(screen.getByRole("button", { name: /CREATE NEW VERSION OF 2/ }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/dev/tasks/variant-template");
  expect(JSON.parse(String(init.body))).toMatchObject({ kind: "animate", variant_change: "breaking" });
});

it("an edit that only shows in tasks with a hint moves only those", () => {
  render(<VariantTemplateEditor template={template} samples={samples} />);
  fireEvent.change(body(), { target: { value: template.body.replace("{hint_line}\n\n", "") } });
  expect(screen.getByTestId("template-impact").textContent).toMatch(/1 of 2[\s\S]*arm~animate v2→v3/);
});

it("warns about a slot the template does not fill", () => {
  render(<VariantTemplateEditor template={template} samples={samples} />);
  fireEvent.change(body(), { target: { value: template.body + " {colour}" } });
  expect(screen.getByText(/Unknown slot \{colour\}/)).toBeTruthy();
});
