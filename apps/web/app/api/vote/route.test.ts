import { describe, it, expect } from "vitest";
import { POST } from "./route";

function post(body: unknown) {
  return POST(
    new Request("http://x", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("vote route", () => {
  it("rejects an unknown / expired token (before cookies or fs)", async () => {
    const res = await post({ token_a: "unknown-a", token_b: "unknown-b", winner: "a" });
    expect(res.status).toBe(400);
    const j = await res.json();
    expect(j.error).toMatch(/expired/);
  });

  it("rejects a bad winner enum", async () => {
    const res = await post({ token_a: "x", token_b: "y", winner: "definitely-not-valid" });
    expect(res.status).toBe(400);
  });

  it("rejects missing tokens", async () => {
    const res = await post({ winner: "a" });
    expect(res.status).toBe(400);
  });

  // Tiered voting (web-launch-017). These validate before token resolution, so a
  // bad dimension/dimensions shape is rejected without needing minted tokens.
  it("rejects a bad dimension enum", async () => {
    const res = await post({ token_a: "x", token_b: "y", winner: "a", dimension: "bogus" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/dimension/);
  });

  it("rejects a non-object dimensions field", async () => {
    const res = await post({ token_a: "x", token_b: "y", winner: "a", dimensions: "light" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/dimensions/);
  });

  it("accepts valid dimension fields past validation (fails later on unknown tokens)", async () => {
    // Well-formed dimension + chips clear validation; the request then fails at
    // token resolution (400 'expired'), proving the shape itself was accepted.
    const res = await post({
      token_a: "unknown-a", token_b: "unknown-b", winner: "a",
      dimension: "overall", dimensions: { light: "a", comp: "tie" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/expired/);
  });

  it("accepts the render dimension (web-launch-023 fifth axis) as a valid lens", async () => {
    // A "render" lens vote clears enum validation, then fails at token resolution.
    const res = await post({
      token_a: "unknown-a", token_b: "unknown-b", winner: "b",
      dimension: "render", dimensions: { render: "b" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/expired/);
  });
});
