// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import DimensionBoard from "./DimensionBoard";
import type { DimStanding } from "@/lib/dimensionStats";

const empty: DimStanding[] = [
  { key: "light", label: "Lighting", rows: [] },
  { key: "comp", label: "Composition", rows: [] },
  { key: "model", label: "Modeling", rows: [] },
  { key: "mtrl", label: "Materials", rows: [] },
  { key: "render", label: "Render", rows: [] },
  { key: "adhr", label: "Adherence", rows: [] },
];

afterEach(cleanup);

describe("DimensionBoard", () => {
  it("renders six full-name labelled boards with a graceful empty state", () => {
    render(<DimensionBoard boards={empty} />);
    for (const label of ["Lighting", "Composition", "Modeling", "Materials", "Render", "Adherence"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getAllByText("no data yet")).toHaveLength(6);
    // Subhead reflects the no-data state.
    expect(screen.getByText(/none cast yet/)).toBeTruthy();
  });

  it("renders ranked rows for a dimension that has data", () => {
    const boards: DimStanding[] = [
      { key: "light", label: "Lighting", rows: [
        { contestant: "A/raw", rating: 1600, provisional: false },
        { contestant: "B/raw", rating: 1400, provisional: false },
      ] },
      ...empty.slice(1),
    ];
    const { container } = render(<DimensionBoard boards={boards} />);
    const lightTable = container.querySelector(".b8-dim table")!;
    expect(within(lightTable as HTMLElement).getByText("1600")).toBeTruthy();
    expect(within(lightTable as HTMLElement).getByText("1400")).toBeTruthy();
    // the other five boards still show empty
    expect(screen.getAllByText("no data yet")).toHaveLength(5);
  });

  it("shows a prov tag and no rank number for provisional rows", () => {
    const boards: DimStanding[] = [
      { key: "light", label: "Lighting", rows: [
        { contestant: "A/raw", rating: 1600, provisional: false },
        { contestant: "B/raw", rating: 1400, provisional: true },
      ] },
      ...empty.slice(1),
    ];
    const { container } = render(<DimensionBoard boards={boards} />);
    const lightTable = container.querySelector(".b8-dim table")! as HTMLElement;
    expect(within(lightTable).getByText("prov")).toBeTruthy();
    expect(within(lightTable).getByText("1")).toBeTruthy();
    expect(within(lightTable).queryByText("2")).toBeNull();
  });
});
