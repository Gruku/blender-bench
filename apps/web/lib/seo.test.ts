// User intent: keep "BlenderBench AI", preview pictures and safe descriptions from silently regressing.
import { describe, expect, it } from "vitest";
import robots from "@/app/robots";
import { breadcrumbJsonLd, clip, DEFAULT_OG_IMAGE, HOME_TITLE, pageMetadata } from "./seo";
import { stampDate } from "./runLabel";

describe("page metadata", () => {
  it("brands every title and always carries a large preview picture", () => {
    expect(pageMetadata({ path: "/" }).title).toBe(HOME_TITLE);
    expect(HOME_TITLE).toContain("BlenderBench AI");
    const page = pageMetadata({ title: "Leaderboard", path: "/leaderboard" });
    expect(page.title).toBe("Leaderboard — BlenderBench AI");
    expect(page.alternates?.canonical).toBe("/leaderboard");
    expect(page.twitter).toMatchObject({ card: "summary_large_image", images: [DEFAULT_OG_IMAGE] });
    expect(pageMetadata({ path: "/x", image: "/api/renders/r/hero.png?width=1280" }).openGraph?.images).toMatchObject([
      { url: "/api/renders/r/hero.png?width=1280" },
    ]);
  });

  it("cuts descriptions at a word, without markdown", () => {
    expect(clip("**Build** a `brig`.")).toBe("Build a brig.");
    const long = clip("word ".repeat(80), 40);
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith("word…")).toBe(true);
  });

  it("dates sitemap entries from the run stamp, and claims nothing it cannot read", () => {
    expect(stampDate("20261129-224019")?.toISOString()).toBe("2026-11-29T22:40:19.000Z");
    expect(stampDate("r1")).toBeNull();
  });

  it("starts breadcrumbs at the site with absolute links", () => {
    const list = breadcrumbJsonLd([{ name: "Tasks", path: "/tasks" }]).itemListElement;
    expect(list.map((i) => i.name)).toEqual(["BlenderBench AI", "Tasks"]);
    expect(list[1].item).toMatch(/^https:.+\/tasks$/);
  });
});

describe("robots.txt", () => {
  // Google's matching: a rule is a path prefix, "*" stands for any run of characters.
  const blocked = (path: string) => {
    const rules = [robots().rules].flat()[0];
    return [rules.disallow ?? []].flat().some((rule) =>
      new RegExp("^" + rule.split("*").map((s) => s.replace(/[.?+^$()[\]{}|\\]/g, "\\$&")).join(".*")).test(path));
  };

  it("keeps crawlers out of the gallery's compare-tray addresses, one per pair of runs", () => {
    expect(blocked("/gallery?cmpA=a__m__r1&cmpB=b__m__r1")).toBe(true);
    expect(blocked("/gallery?task=goldfish&cmpB=b__m__r1&page=2")).toBe(true);
  });

  it("leaves the gallery itself, its scene filter and pages, and run pages open", () => {
    for (const path of ["/", "/gallery", "/gallery?task=goldfish", "/gallery?page=2", "/runs/a__m__r1?view=splat", "/sandbox?task=goldfish"]) {
      expect(blocked(path), path).toBe(false);
    }
  });
});
