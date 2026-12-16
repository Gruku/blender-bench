// User intent: video downloads get a readable name and the attachment flag on every page, and absent videos show no button.
import { describe, expect, it } from "vitest";
import { MP4_MISSING_REASON, attachmentDisposition, renderDownloadName, runBaseName, videoDownloads, withDownloadFlag } from "./runDownloads";

const RUN = "corgi-beach-ball__gpt-6.2-astra-think-xhigh__r1__20261130-114652";

describe("run download names", () => {
  it("drop the timestamp like the harness's share_filename", () => {
    expect(runBaseName(RUN)).toBe("corgi-beach-ball__gpt-6.2-astra-think-xhigh__r1");
    expect(runBaseName("a__b__c")).toBe("a__b__c");
    expect(renderDownloadName(RUN, "orbit.webm")).toBe("corgi-beach-ball__gpt-6.2-astra-think-xhigh__r1__orbit.webm");
  });
  it("write a Content-Disposition that survives odd characters", () => {
    expect(attachmentDisposition("a__b__r1__animation.webm")).toBe(
      "attachment; filename=\"a__b__r1__animation.webm\"; filename*=UTF-8''a__b__r1__animation.webm",
    );
    expect(attachmentDisposition('x"yé.webm')).toContain('filename="x_y_.webm"');
  });
  it("add the flag after any existing query", () => {
    expect(withDownloadFlag("/api/renders/r/animation.webm")).toBe("/api/renders/r/animation.webm?download=1");
    expect(withDownloadFlag("/api/dev/runner/runs/r/renders/orbit.webm?bench_runner=a")).toBe("/api/dev/runner/runs/r/renders/orbit.webm?bench_runner=a&download=1");
  });
});

describe("videoDownloads", () => {
  const BASE = "corgi-beach-ball__gpt-6.2-astra-think-xhigh__r1";
  it("offers MP4 then WEBM for each video the run has, and nothing for the others", () => {
    expect(videoDownloads(RUN, { video: "/api/renders/x/animation.webm", videoMp4: "/api/renders/x/animation.mp4" })).toEqual([
      { label: "DOWNLOAD VIDEO .MP4", href: "/api/renders/x/animation.mp4?download=1", name: `${BASE}__animation.mp4` },
      { label: "DOWNLOAD VIDEO .WEBM", href: "/api/renders/x/animation.webm?download=1", name: `${BASE}__animation.webm` },
    ]);
    expect(videoDownloads(RUN, { orbit: "/api/dev/runner/runs/x/renders/orbit.webm?bench_runner=a", orbitMp4: "/api/dev/runner/runs/x/renders/orbit.mp4?bench_runner=a" })).toEqual([
      { label: "DOWNLOAD ORBIT .MP4", href: "/api/dev/runner/runs/x/renders/orbit.mp4?bench_runner=a&download=1", name: `${BASE}__orbit.mp4` },
      { label: "DOWNLOAD ORBIT .WEBM", href: "/api/dev/runner/runs/x/renders/orbit.webm?bench_runner=a&download=1", name: `${BASE}__orbit.webm` },
    ]);
    expect(videoDownloads(RUN, { video: undefined, orbit: null })).toEqual([]);
  });
  it("lists a disabled MP4 with the reason when only the webm exists (never a dead link)", () => {
    const links = videoDownloads(RUN, { video: "/api/renders/x/animation.webm", videoMp4: null });
    expect(links.map((l) => l.label)).toEqual(["DOWNLOAD VIDEO .MP4", "DOWNLOAD VIDEO .WEBM"]);
    expect(links[0]).toMatchObject({ href: null, reason: MP4_MISSING_REASON });
    expect(links[1].href).toBe("/api/renders/x/animation.webm?download=1");
  });
  it("lists both videos independently: one twin made, the other not", () => {
    const links = videoDownloads(RUN, { video: "/a/animation.webm", videoMp4: "/a/animation.mp4", orbit: "/a/orbit.webm" });
    expect(links.map((l) => [l.label, l.href !== null])).toEqual([
      ["DOWNLOAD VIDEO .MP4", true], ["DOWNLOAD VIDEO .WEBM", true], ["DOWNLOAD ORBIT .MP4", false], ["DOWNLOAD ORBIT .WEBM", true],
    ]);
  });
  it("takes the file name from the url (repair cache keys included)", () => {
    expect(videoDownloads(RUN, { video: "/api/renders/x/animation.webm?repair=2026", videoMp4: "/api/renders/x/animation.mp4?repair=2026" }).map((l) => l.name)).toEqual([
      expect.stringMatching(/__animation\.mp4$/), expect.stringMatching(/__animation\.webm$/),
    ]);
  });
});
