// @vitest-environment jsdom
// User intent: the operator sees the quiet window and saves edits through the runner proxy (dev header, PUT).
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QuietHoursPanel, describeQuiet } from "./QuietHoursPanel";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const st = (over = {}) => ({ windows: [{ start: "22:00", end: "07:00" }], active: false, active_until: null, now: "x", timezone: "CET", ...over });

describe("QuietHoursPanel", () => {
  it("describes states", () => {
    expect(describeQuiet(st({ active: true, active_until: "2026-11-26T07:00+01:00" }))).toContain("until 07:00");
    expect(describeQuiet(st({ windows: [] }))).toContain("No quiet hours");
  });
  it("loads and saves via PUT with the dev header", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json(init?.method === "PUT" ? st({ windows: [{ start: "22:00", end: "07:00" }, { start: "22:00", end: "07:00" }] }) : st());
    }));
    render(<QuietHoursPanel />);
    await screen.findByLabelText("Window 1 start");
    fireEvent.click(screen.getByText("ADD WINDOW"));
    fireEvent.click(screen.getByText("SAVE"));
    await waitFor(() => expect(calls.some((c) => c.init?.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.init?.method === "PUT")!;
    expect(put.url).toBe("/api/dev/runner/api/quiet-hours");
    expect((put.init!.headers as Record<string, string>)["x-bench-dev"]).toBe("1");
    expect(JSON.parse(String(put.init!.body)).windows).toHaveLength(2);
  });
});
