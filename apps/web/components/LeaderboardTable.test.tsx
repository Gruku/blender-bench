// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import LeaderboardTable, { type BoardRow } from "./LeaderboardTable";

afterEach(cleanup);

const base = { harness: "raw", runs: 3, doneRate: 1, completionRate: 1, completed: 3, avgCost: 0.5, avgCalls: 10, avgDurationS: 90, votes: 8, provisional: false, compare: null };
const rows: BoardRow[] = [
  { ...base, contestant: "sonnet-5/raw", rating: 1560, interval: { lo: 1500, hi: 1620 } },
  { ...base, contestant: "glm-5.2/raw", rating: 1440, votes: 2, provisional: true, interval: null },
  { ...base, contestant: "unrated/raw", rating: null, votes: 0, provisional: true, interval: null },
];

describe("LeaderboardTable", () => {
  it("shows the rating with its half-width and a whisker on the shared axis", () => {
    const { container } = render(<LeaderboardTable rows={rows} domain={[1400, 1600]} />);
    expect(screen.getByText("1560")).toBeTruthy();
    expect(screen.getByText(/±60/)).toBeTruthy();
    const iv = container.querySelectorAll(".b8-iv");
    expect(iv).toHaveLength(2); // the unrated row draws nothing
    expect(iv[0].getAttribute("aria-label")).toBe("rating 1560, 90% interval 1500 to 1620");
    expect((iv[0].querySelector(".b8-iv-whisk") as HTMLElement).style.left).toBe("50%");
    // a provisional row keeps its dot but draws no whisker and says why
    expect(iv[1].querySelector(".b8-iv-whisk")).toBeNull();
    expect(iv[1].getAttribute("aria-label")).toContain("interval not available");
    expect(screen.getAllByText("prov")).toHaveLength(2);
  });

  it("labels the axis ends so the whiskers can be read as numbers", () => {
    render(<LeaderboardTable rows={rows} domain={[1400, 1600]} />);
    expect(screen.getByText("1400")).toBeTruthy();
    expect(screen.getByText("1600")).toBeTruthy();
    expect(screen.getByText("90% interval")).toBeTruthy();
  });

  it("says the bench is idle with no rows", () => {
    render(<LeaderboardTable rows={[]} domain={[1400, 1600]} />);
    expect(screen.getByText(/bench idle/)).toBeTruthy();
  });
});
