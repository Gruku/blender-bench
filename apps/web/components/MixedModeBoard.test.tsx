// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import MixedModeBoard from "./MixedModeBoard";

afterEach(cleanup);

describe("MixedModeBoard", () => {
  it("renders one row per contestant with a rating cell per mode", () => {
    const { container, getByText } = render(
      <MixedModeBoard
        rows={[
          { contestant: "sonnet-5", mode: "full", rating: 1600, runs: 3 },
          { contestant: "sonnet-5", mode: "oneshot", rating: 1400, runs: 2 },
        ]}
      />,
    );
    expect(getByText("1600")).toBeTruthy();
    expect(getByText("1400")).toBeTruthy();
    expect(container.querySelectorAll(".elo-dash")).toHaveLength(1);
  });

  it("renders nothing when there are no rows", () => {
    const { container } = render(<MixedModeBoard rows={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
