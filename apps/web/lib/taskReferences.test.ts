import { describe, it, expect } from "vitest";
import { referenceCredit, referenceImagePaths, referenceUrls } from "./taskReferences";

describe("taskReferences", () => {
  it("keeps only image references", () => {
    expect(referenceImagePaths({ references: ["_assets/t/a.PNG", "_assets/t/b.blend", "../x.png", "_assets/t/c.webp"] }))
      .toEqual(["_assets/t/a.PNG", "_assets/t/c.webp"]);
    expect(referenceImagePaths(null)).toEqual([]);
  });
  it("builds public asset urls", () => {
    expect(referenceUrls({ id: "t", references: ["_assets/t/a b.png"] })).toEqual(["/api/task-asset/t/_assets/t/a%20b.png"]);
  });
  it("reads a reference's attribution from its SOURCES.md section only", () => {
    const md = [
      "# sources",
      "## ref-1.jpg",
      "- Artist: someone",
      '- Attribution: "Painting" by A. Artist, CC BY 3.0.',
      "## ref-2.jpg",
      "- Attribution: other",
    ].join("\n");
    expect(referenceCredit(md, "_assets/t/ref-1.jpg")).toBe('"Painting" by A. Artist, CC BY 3.0.');
    expect(referenceCredit(md, "_assets/t/ref-2.jpg")).toBe("other");
    expect(referenceCredit(md, "_assets/t/ref-3.jpg")).toBeNull();
  });
});
