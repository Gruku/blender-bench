// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import Methodology from "./page";

vi.mock("@/components/Masthead", () => ({ default: () => <nav>masthead</nav> }));
vi.mock("@/components/SiteFooter", () => ({ default: () => <footer>footer</footer> }));

afterEach(cleanup);

describe("Methodology page", () => {
  it("publishes the load-bearing bench facts", () => {
    render(<Methodology />);
    expect(screen.getByText(/50 tool calls/i)).toBeTruthy();
    expect(screen.getByText(/90 minutes/i)).toBeTruthy();
    expect(screen.getByText(/400 views and 40,000 training steps/i)).toBeTruthy();
    expect(screen.getByText(/raw GLB/i)).toBeTruthy();
    expect(screen.getAllByText(/animated version/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/1536/)).toBeTruthy();
    expect(screen.getByText(/64 samples/i)).toBeTruthy();
    expect(screen.getByText(/Done %/)).toBeTruthy();
    expect(screen.getByText(/Completion rate/)).toBeTruthy();
    expect(screen.getByText(/style recognition/)).toBeTruthy();
    expect(screen.getByText(/hidden/i)).toBeTruthy();
  });
});
