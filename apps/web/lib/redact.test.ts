// User intent: the web redaction must agree case-for-case with the publish sanitizer (shared fixture),
// and the public serving switch must stay off for the operator's local stack (BENCH_DEV=1).
import { describe, expect, it } from "vitest";
import fixture from "./__fixtures__/redactionCases.json";
import { hostTerms, redactForPublic, redactJsonForPublic, redactText } from "./redact";

const OPENROUTER_KEY = "sk-or-v1-" + "0".repeat(40);
const data = JSON.parse(JSON.stringify(fixture).replaceAll("{{openrouter-key}}", OPENROUTER_KEY)) as typeof fixture;

describe("redactText (shared fixture with transcript_safety.redact_text)", () => {
  for (const c of data.cases as { name: string; input: string; expected: string; secrets?: boolean }[]) {
    it(c.name, () => {
      const out = redactText(c.input, { terms: data.terms, secrets: c.secrets ?? false });
      expect(out).toBe(c.expected);
      expect(redactText(out, { terms: data.terms, secrets: c.secrets ?? false })).toBe(out);
    });
  }
});

describe("public serving switch", () => {
  const leak = String.raw`C:\\Users\\alice\\Downloads\\Telegram Desktop\\blender-bench-runner-windows\\x.py`;
  it("redacts when not BENCH_DEV, with server terms and secrets", () => {
    const env = { BENCH_REDACT_TERMS: "Northlab, Kestrel" };
    expect(redactForPublic(leak + " on Northlab", env)).toBe("<runner>\\\\x.py on <host>");
    expect(redactForPublic("k=" + OPENROUTER_KEY, env)).toBe("k=<secret>");
  });
  it("is a no-op for the operator's local stack", () => {
    expect(redactForPublic(leak, { BENCH_DEV: "1" })).toBe(leak);
  });
  it("walks parsed metrics, keys and nested arrays", () => {
    const metrics = { runner: "Northlab", errors: ["File " + leak], capture: { n: 3 } };
    const out = redactJsonForPublic(metrics, {});
    expect(out).toEqual({ runner: "Northlab", errors: ["File <runner>\\\\x.py"], capture: { n: 3 } });
  });
  it("hostTerms drops short and common words", () => {
    expect(hostTerms(["abc", "blender", "Northlab", "127.0.0.1:8766", " Kestrel "])).toEqual(["Northlab", "Kestrel"]);
  });
});
