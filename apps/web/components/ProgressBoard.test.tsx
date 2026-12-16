// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import ProgressBoard from "./ProgressBoard";

afterEach(cleanup);

describe("ProgressBoard", () => {
  it("explains why it is empty before animated versions are voted on", () => {
    render(<ProgressBoard shifts={[]} animationVotes={0} />);
    expect(screen.getByText(/No votes on animated versions yet/)).toBeTruthy();
  });

  it("says when votes exist but nobody is rated on both boards", () => {
    render(<ProgressBoard shifts={[]} animationVotes={4} />);
    expect(screen.getByText(/No model is rated on both boards yet/)).toBeTruthy();
  });

  it("lists ranks and the change in each direction", () => {
    render(
      <ProgressBoard
        animationVotes={9}
        shifts={[
          { contestant: "a/raw", sceneRank: 1, animationRank: 3, sceneRating: 1600, animationRating: 1450, shift: -2, provisional: false },
          { contestant: "b/raw", sceneRank: 2, animationRank: 1, sceneRating: 1500, animationRating: 1550, shift: 1, provisional: false },
          { contestant: "c/raw", sceneRank: 3, animationRank: 3, sceneRating: 1400, animationRating: 1400, shift: 0, provisional: true },
        ]}
      />,
    );
    expect(screen.getByText("▼ 2")).toBeTruthy();
    expect(screen.getByText("▲ 1")).toBeTruthy();
    expect(screen.getByText("same")).toBeTruthy();
    expect(screen.getByText(/3 models rated on both boards/)).toBeTruthy();
  });
});
