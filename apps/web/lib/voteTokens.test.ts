import { describe, it, expect } from "vitest";
import { mintToken, resolveToken } from "./voteTokens";

const DAY = 24 * 60 * 60 * 1000;

describe("voteTokens", () => {
  it("mints a token that resolves back to the run id", () => {
    const t = mintToken("cabin-pond__anthropic-claude-sonnet-5__raw__r1__20260101-000000");
    expect(resolveToken(t)).toBe("cabin-pond__anthropic-claude-sonnet-5__raw__r1__20260101-000000");
  });

  it("returns null for an unknown token", () => {
    expect(resolveToken("does-not-exist")).toBeNull();
  });

  it("expires a token older than 24h", () => {
    const t = mintToken("run-y", 0);
    expect(resolveToken(t, 0)).toBe("run-y");
    expect(resolveToken(t, DAY + 1)).toBeNull();
  });

  it("prunes expired entries when a new token is minted", () => {
    const old = mintToken("run-old", 1000);
    mintToken("run-new", 1000 + DAY + 5); // mint prunes entries >24h old
    expect(resolveToken(old, 1000 + DAY + 5)).toBeNull();
  });
});
