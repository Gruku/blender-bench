import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "./Markdown";

describe("Markdown", () => {
  it("renders gfm markdown to HTML and ignores raw html (no rehype-raw)", () => {
    const html = renderToStaticMarkup(
      <Markdown>{"# Title\n\n- a\n- b\n\n`code` and <script>alert(1)</script>"}</Markdown>,
    );
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<li>a</li>");
    expect(html).toContain("<code>code</code>");
    // raw HTML must NOT be rendered as an element
    expect(html).not.toContain("<script>");
  });
});
