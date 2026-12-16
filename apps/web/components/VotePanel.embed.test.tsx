// @vitest-environment jsdom
// User intent: a vote cast from the embedded widget is tagged as such (and carries the voter-id fallback); a normal vote is not.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import VotePanel, { type PairData } from "./VotePanel";
import { DimensionVoteProvider } from "./DimensionVote";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./ImageModal", () => ({ useImageModal: () => ({ isOpen: false, open: vi.fn(), openScene: vi.fn() }) }));

const slot = (t: string) => ({ token: t, glbSrc: null, renderUrl: null, frames: [], videoSrc: null, orbitVideoSrc: null, cameraSource: null });
const pair: PairData = { task: "smoke-cube", prompt: "x", a: slot("ta"), b: slot("tb"), isSideSwap: false, isRepeat: false, lens: null };

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function castVote(embed: boolean) {
  const f = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      winner: "a",
      a: { contestant: "model-a", rank: 1, rating: 1500, wlt: { w: 1, l: 0, t: 0 }, done: true, cost: 0.1 },
      b: { contestant: "model-b", rank: 2, rating: 1400, wlt: { w: 0, l: 1, t: 0 }, done: true, cost: 0.1 },
    }),
  });
  vi.stubGlobal("fetch", f);
  render(
    <DimensionVoteProvider tokenA="ta" tokenB="tb" pairLens={null}>
      <VotePanel pair={pair} embed={embed} />
    </DimensionVoteProvider>,
  );
  fireEvent.click(screen.getByText(/A WINS/));
  fireEvent.click(screen.getByText(/SUBMIT/));
  await waitFor(() => expect(f).toHaveBeenCalled());
  return JSON.parse(f.mock.calls[0][1].body);
}

describe("VotePanel embed tagging", () => {
  it("an embedded vote says source=embed and carries a stable voter id", async () => {
    const body = await castVote(true);
    expect(body.source).toBe("embed");
    expect(body.session_hint).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.winner).toBe("a");
    expect(body).toHaveProperty("token_a", "ta");
  });
  it("a normal vote has none of those fields", async () => {
    const body = await castVote(false);
    expect(body).not.toHaveProperty("source");
    expect(body).not.toHaveProperty("session_hint");
    expect(body).not.toHaveProperty("embed_host");
  });
});
