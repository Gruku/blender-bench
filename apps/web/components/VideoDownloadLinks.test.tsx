// User intent: MP4 and WEBM downloads sit side by side; a missing MP4 is a disabled button that says why, never a dead link.
// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { videoDownloads } from "@/lib/runDownloads";
import VideoDownloadLinks from "./VideoDownloadLinks";

afterEach(cleanup);

const RUN = "spin-cube__m__raw__r1__20260101-000000";

describe("VideoDownloadLinks", () => {
  it("renders MP4 and WEBM as links that save under the readable name", () => {
    render(<VideoDownloadLinks links={videoDownloads(RUN, { video: "/api/renders/r/animation.webm", videoMp4: "/api/renders/r/animation.mp4" })} />);
    const mp4 = screen.getByRole("link", { name: "DOWNLOAD VIDEO .MP4" });
    expect(mp4.getAttribute("href")).toBe("/api/renders/r/animation.mp4?download=1");
    expect(mp4.getAttribute("download")).toBe("spin-cube__m__raw__r1__animation.mp4");
    expect(screen.getByRole("link", { name: "DOWNLOAD VIDEO .WEBM" }).getAttribute("href")).toBe("/api/renders/r/animation.webm?download=1");
    expect(screen.queryByTestId("download-unavailable")).toBeNull();
  });

  it("shows a disabled MP4 with the reason when it is not made yet, and keeps the WEBM link", () => {
    render(<VideoDownloadLinks links={videoDownloads(RUN, { orbit: "/api/renders/r/orbit.webm", orbitMp4: null })} />);
    const off = screen.getByTestId("download-unavailable") as HTMLButtonElement;
    expect(off.disabled).toBe(true);
    expect(off.textContent).toContain("DOWNLOAD ORBIT .MP4");
    expect(off.textContent).toContain("MP4 not made yet");
    expect(screen.queryByRole("link", { name: /\.MP4/ })).toBeNull();
    expect(screen.getByRole("link", { name: "DOWNLOAD ORBIT .WEBM" }).getAttribute("href")).toBe("/api/renders/r/orbit.webm?download=1");
  });

  it("renders nothing for a run with no videos", () => {
    const { container } = render(<VideoDownloadLinks links={videoDownloads(RUN, {})} />);
    expect(container.textContent).toBe("");
  });
});
