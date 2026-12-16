// User intent: lock down how transcripts are decoded for display — escape soup becomes real lines,
// errors are recognised, and the privacy placeholders are split out exactly.
import { describe, expect, it } from "vitest";
import {
  BLOCK_CAP, capBlock, capDisplayBlock, decodeToolResult, describeArguments, formatBytes,
  isLongBlock, looksLikeError, previewLine, sizeNote, splitPlaceholders, windowItems,
} from "./transcriptDisplay";
import { PLACEHOLDERS } from "./redact";

describe("splitPlaceholders", () => {
  it("splits every placeholder out of plain text, losslessly", () => {
    const text = PLACEHOLDERS.map((name) => `a ${name} b`).join(" | ");
    const pieces = splitPlaceholders(text);
    expect(pieces.filter((p) => p.kind === "placeholder").map((p) => p.text))
      .toEqual([...PLACEHOLDERS]);
    expect(pieces.map((p) => p.text).join("")).toBe(text);
  });

  it("leaves other angle-bracket text alone", () => {
    const pieces = splitPlaceholders("List<int> <modules> <runner2> <html>");
    expect(pieces).toEqual([{ kind: "text", text: "List<int> <modules> <runner2> <html>" }]);
  });

  it("handles adjacent and edge placeholders and the empty string", () => {
    expect(splitPlaceholders("<home><repo>")).toEqual([
      { kind: "placeholder", text: "<home>" }, { kind: "placeholder", text: "<repo>" },
    ]);
    expect(splitPlaceholders("")).toEqual([]);
    expect(splitPlaceholders("x <ip>")).toEqual([
      { kind: "text", text: "x " }, { kind: "placeholder", text: "<ip>" },
    ]);
  });
});

describe("decodeToolResult", () => {
  it("decodes an error result and its traceback into real lines", () => {
    const raw = JSON.stringify({
      status: "error",
      message: "Traceback (most recent call last):\n  File \"<runner>\\x.py\", line 3\nNameError: name 'A' is not defined\n",
    });
    const decoded = decodeToolResult(raw);
    expect(decoded.isError).toBe(true);
    expect(decoded.status).toBe("error");
    expect(decoded.blocks).toHaveLength(1);
    expect(decoded.blocks[0].label).toBe("message");
    expect(decoded.blocks[0].text.split("\n").length).toBeGreaterThan(3);
    expect(decoded.blocks[0].text).not.toContain("\\n");
    expect(decoded.blocks[0].error).toBe(true);
  });

  it("shows an ok result string as text and nested JSON as structured JSON", () => {
    const ok = decodeToolResult(JSON.stringify({ status: "ok", result: "line1\nline2" }));
    expect(ok.isError).toBe(false);
    expect(ok.blocks).toEqual([{ label: "result", kind: "text", text: "line1\nline2" }]);

    const nested = decodeToolResult(JSON.stringify({ status: "ok", result: JSON.stringify({ objects: ["Cube"] }) }));
    expect(nested.blocks[0].kind).toBe("json");
    expect(nested.blocks[0].text).toContain('"objects"');
    expect(nested.blocks[0].text).toContain("\n");
  });

  it("treats a traceback in plain (non-JSON) text as an error and keeps the text", () => {
    const decoded = decodeToolResult("Traceback (most recent call last):\n  boom");
    expect(decoded.isError).toBe(true);
    expect(decoded.blocks[0].text).toBe("Traceback (most recent call last):\n  boom");
  });

  it("decodes a double-encoded JSON string once", () => {
    const decoded = decodeToolResult(JSON.stringify(JSON.stringify({ status: "ok", result: "a\nb" })));
    expect(decoded.blocks[0].text).toBe("a\nb");
  });

  it("returns plain text unchanged and an ok status with no blocks for an empty result", () => {
    expect(decodeToolResult("just text").blocks).toEqual([{ kind: "text", text: "just text" }]);
    expect(decodeToolResult('{"status":"ok"}')).toEqual({ status: "ok", isError: false, blocks: [] });
    expect(decodeToolResult("").blocks).toEqual([]);
  });
});

describe("describeArguments", () => {
  it("makes code a code block with real line breaks, and keeps other arguments as JSON", () => {
    const blocks = describeArguments({ code: "import bpy\nprint(1)", mode: "fast" });
    expect(blocks[0]).toEqual({ label: "code", kind: "code", text: "import bpy\nprint(1)" });
    expect(blocks[1].kind).toBe("json");
    expect(blocks[1].text).toContain('"mode": "fast"');
  });

  it("parses a raw JSON string and tolerates malformed ones", () => {
    expect(describeArguments('{"code":"a\\nb"}')[0].text).toBe("a\nb");
    expect(describeArguments("{ not json")).toEqual([{ label: "arguments", kind: "text", text: "{ not json" }]);
    expect(describeArguments(undefined)).toEqual([]);
    expect(describeArguments({})).toEqual([]);
  });
});

describe("sizes and caps", () => {
  it("caps at a limit without losing track of how much was cut", () => {
    expect(capBlock("abc", 10)).toEqual({ text: "abc", cut: 0 });
    expect(capBlock("x".repeat(50), 20)).toEqual({ text: "x".repeat(20), cut: 30 });
    const block = capDisplayBlock({ kind: "text", text: "y".repeat(BLOCK_CAP + 5) });
    expect(block.text).toHaveLength(BLOCK_CAP);
    expect(block.cut).toBe(5);
  });

  it("formats size notes and decides what collapses", () => {
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(6246)).toBe("6.1 KB");
    expect(sizeNote("a\nb\nc")).toBe("3 lines · 5 B");
    expect(isLongBlock("short")).toBe(false);
    expect(isLongBlock("l\n".repeat(20))).toBe(true);
    expect(isLongBlock("x".repeat(1300))).toBe(true);
    expect(previewLine("\n  first line  \nsecond")).toBe("first line");
  });

  it("recognises errors without parsing", () => {
    expect(looksLikeError('{ "status": "error", "message": "x" }')).toBe(true);
    expect(looksLikeError("Traceback (most recent call last):")).toBe(true);
    expect(looksLikeError('{"status":"ok"}')).toBe(false);
  });

  it("windows a long list into head and tail with a count of the rest", () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    expect(windowItems(items, 2, 3)).toEqual({ head: [0, 1], tail: [7, 8, 9], omitted: 5 });
    expect(windowItems(items, 5, 5)).toEqual({ head: items, tail: [], omitted: 0 });
  });
});
