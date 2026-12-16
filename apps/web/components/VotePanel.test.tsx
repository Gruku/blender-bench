// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import VotePanel, { UNDO_MS, type PairData } from "./VotePanel";
import { SLOTS_LOADED_CAP_MS } from "@/lib/useSlotsLoaded";
import { DimensionVoteProvider, DimensionSidebar } from "./DimensionVote";
import { useImageModal } from "./ImageModal";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

// The lightbox context is mocked so tests control `isOpen` (the vote-key guard)
// without mounting a provider; default is closed so the existing suites are unaffected.
vi.mock("./ImageModal", () => ({ useImageModal: vi.fn() }));

beforeEach(() => {
  vi.mocked(useImageModal).mockReturnValue({ isOpen: false, open: vi.fn() });
  setMobileViewport(false);
  // The lens-rounds preference is localStorage-backed; isolate it per test so
  // an enabled lens in one case never bleeds into the default-off assertions.
  localStorage.clear();
});

function setMobileViewport(matches: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

/** A vote endpoint that resolves with a reveal payload; returns the mock so tests
 *  can inspect the recorded winner / call count. */
function stubVoteFetch(): ReturnType<typeof vi.fn> {
  const f = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      winner: "a",
      a: { contestant: "model-a", rank: 1, rating: 1500, wlt: { w: 1, l: 0, t: 0 }, done: true, cost: 0.1 },
      b: { contestant: "model-b", rank: 2, rating: 1400, wlt: { w: 0, l: 1, t: 0 }, done: true, cost: 0.1 },
    }),
  });
  vi.stubGlobal("fetch", f);
  return f;
}

const sentWinner = (f: ReturnType<typeof vi.fn>) => JSON.parse(f.mock.calls[0][1].body).winner;
const sentBody = (f: ReturnType<typeof vi.fn>) => JSON.parse(f.mock.calls[0][1].body);

function makePair(prefix: string, lens: PairData["lens"] = null): PairData {
  return {
    task: "smoke-cube",
    prompt: "Build a single grey cube at the origin.",
    a: { token: `${prefix}-a`, glbSrc: null, renderUrl: null, frames: [], videoSrc: null, orbitVideoSrc: null, cameraSource: null },
    b: { token: `${prefix}-b`, glbSrc: null, renderUrl: null, frames: [], videoSrc: null, orbitVideoSrc: null, cameraSource: null },
    isSideSwap: false,
    isRepeat: false,
    lens,
  };
}

// The panel + its sidebar chips share state through DimensionVoteProvider (the
// dimension signal must ride in the same POST). Tests mount both under the
// provider, exactly as VoteBooth composes them, so chip clicks in the sidebar
// reach the panel's submit.
function Booth({ pair }: { pair: PairData }) {
  return (
    <DimensionVoteProvider tokenA={pair.a.token} tokenB={pair.b.token} pairLens={pair.lens}>
      <VotePanel pair={pair} />
      <DimensionSidebar />
    </DimensionVoteProvider>
  );
}

describe("VotePanel", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    refresh.mockClear();
  });

  it("returns to the vote bar when a new pair prop arrives after a reveal (regression: stuck NEXT PAIR)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          winner: "a",
          a: { contestant: "model-a", rank: 1, rating: 1500, wlt: { w: 1, l: 0, t: 0 }, done: true, cost: 0.1 },
          b: { contestant: "model-b", rank: 2, rating: 1400, wlt: { w: 0, l: 1, t: 0 }, done: true, cost: 0.1 },
        }),
      }),
    );

    const { rerender } = render(<Booth pair={makePair("p1")} />);

    // Vote and submit, driving the component into the revealed state.
    fireEvent.click(screen.getByText(/A WINS/));
    fireEvent.click(screen.getByText(/SUBMIT/));

    await waitFor(() => expect(screen.getByText(/NEXT PAIR/)).toBeTruthy());
    expect(screen.queryByText(/SUBMIT/)).toBeNull();

    // Simulate what NEXT PAIR's router.refresh() does: the server hands down a
    // new `pair` prop while React reconciles VotePanel in place (no remount).
    rerender(<Booth pair={makePair("p2")} />);

    expect(screen.queryByText(/NEXT PAIR/)).toBeNull();
    expect(screen.getByText(/SUBMIT/)).toBeTruthy();
    expect(screen.getByText(/A WINS/)).toBeTruthy();
    expect(screen.getByText(/B WINS/)).toBeTruthy();
  });

  it("does not carry a stale reveal/choice across pairs even without a submit in between", () => {
    const { rerender } = render(<Booth pair={makePair("p1")} />);
    fireEvent.click(screen.getByText(/A WINS/));
    expect(screen.getByText(/A WINS/).className).toContain("on");

    rerender(<Booth pair={makePair("p2")} />);

    expect(screen.getByText(/A WINS/).className).not.toContain("on");
  });

  it.each([
    ["ArrowLeft", "a"],
    ["ArrowRight", "b"],
    ["t", "tie"],
    ["x", "both_bad"],
    ["ArrowDown", "tie"],
  ])("submits %s as winner %s", async (key, winner) => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.keyDown(window, { key });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(sentWinner(f)).toBe(winner);
  });

  it.each([
    ["Digit1", "a"],
    ["Digit2", "b"],
    ["Digit3", "tie"],
    ["Digit4", "both_bad"],
  ])("submits top-row %s as winner %s (one-handed alternative)", async (code, winner) => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.keyDown(window, { key: code.replace("Digit", ""), code });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(sentWinner(f)).toBe(winner);
  });

  it("leaves the numpad digits free for viewport keys (Numpad1 does not vote)", () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    // NumLock-on numpad "1" reports key "1" but code "Numpad1" — must not submit.
    fireEvent.keyDown(window, { key: "1", code: "Numpad1" });

    expect(f).not.toHaveBeenCalled();
  });

  it("confirms a mouse-selected pick with Space (Enter alternative)", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.click(screen.getByText(/B WINS/));
    fireEvent.keyDown(window, { key: " ", code: "Space" });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(sentWinner(f)).toBe("b");
  });

  it("advances to the next pair with Space after a reveal", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByText(/NEXT PAIR/)).toBeTruthy());

    // The keydown effect re-binds when `reveal` lands; retry Space until the
    // reveal-branch handler is live, then assert it advanced (and didn't re-vote).
    await waitFor(() => {
      fireEvent.keyDown(window, { key: " ", code: "Space" });
      expect(refresh).toHaveBeenCalledTimes(1);
    });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("auto-advances three seconds after reveal only when opted in", async () => {
    vi.useFakeTimers();
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const autoNext = screen.getByRole("checkbox", { name: /auto-next after 3 seconds/i }) as HTMLInputElement;
    expect(autoNext.checked).toBe(false);

    act(() => vi.advanceTimersByTime(3000));
    expect(refresh).not.toHaveBeenCalled();

    fireEvent.click(autoNext);
    expect(autoNext.checked).toBe(true);
    expect(localStorage.getItem("blender-bench:auto-next-pair")).toBe("true");

    act(() => vi.advanceTimersByTime(2999));
    expect(refresh).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("marks only the chosen side's slot selected on a mouse pick", () => {
    const { container } = render(<Booth pair={makePair("p1")} />);

    fireEvent.click(screen.getByText(/A WINS/));

    const selected = container.querySelectorAll(".run-slot.selected");
    expect(selected.length).toBe(1);
    expect(selected[0].textContent).toContain("Slot A");
  });

  it("locks mobile voting until both variants have been opened", async () => {
    setMobileViewport(true);
    const f = stubVoteFetch();
    const { container } = render(<Booth pair={makePair("p1")} />);

    const variantA = screen.getByRole("tab", { name: /VARIANT A/i });
    const variantB = screen.getByRole("tab", { name: /VARIANT B/i });
    const aWins = screen.getByText(/A WINS/) as HTMLButtonElement;

    await waitFor(() => expect(aWins.disabled).toBe(true));
    expect(variantA.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("#candidate-a")?.className).toContain("mobile-active");
    expect(container.querySelector("#candidate-b")?.className).not.toContain("mobile-active");

    // The synchronous submit guard also blocks a direct/keyboard vote before
    // both candidates are seen, independently of the disabled button state.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(f).not.toHaveBeenCalled();

    fireEvent.click(variantB);
    await waitFor(() => expect(aWins.disabled).toBe(false));
    expect(variantB.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("#candidate-b")?.className).toContain("mobile-active");
    expect(screen.getByText(/BOTH VIEWED/)).toBeTruthy();

    fireEvent.click(aWins);
    fireEvent.click(screen.getByText(/SUBMIT/));
    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(sentWinner(f)).toBe("a");
  });

  it("resets the mobile candidate and view gate for every new pair", async () => {
    setMobileViewport(true);
    const { rerender } = render(<Booth pair={makePair("p1")} />);

    fireEvent.click(screen.getByRole("tab", { name: /VARIANT B/i }));
    await waitFor(() => expect((screen.getByText(/A WINS/) as HTMLButtonElement).disabled).toBe(false));

    rerender(<Booth pair={makePair("p2")} />);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /VARIANT A/i }).getAttribute("aria-selected")).toBe("true");
      expect((screen.getByText(/A WINS/) as HTMLButtonElement).disabled).toBe(true);
    });
    expect(screen.getByText(/open Variant B/i)).toBeTruthy();
  });

  it("skips (re-deals without recording) on S and does not submit", () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.keyDown(window, { key: "s" });

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(f).not.toHaveBeenCalled();
  });

  it("ignores shortcuts while typing in a field or with a modifier held", () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    const input = document.createElement("input");
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: "ArrowLeft" }); // focus is in a text field
    fireEvent.keyDown(window, { key: "ArrowLeft", ctrlKey: true }); // modifier held
    document.body.removeChild(input);

    expect(f).not.toHaveBeenCalled();
  });

  it("guards against double-submission from rapid keypresses (one request)", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowRight" }); // same frame, request in flight

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(sentWinner(f)).toBe("a");
  });

  it("stops accepting vote keys once revealed (only advances the pair)", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByText(/NEXT PAIR/)).toBeTruthy());
    // waitFor resolves on the DOM commit, before React's passive effects re-bind the
    // key handler to the revealed state; under load the keys below would otherwise
    // reach the stale pre-reveal handler. Flush effects first.
    await act(async () => {});

    fireEvent.keyDown(window, { key: "ArrowRight" }); // ignored in the revealed state
    fireEvent.keyDown(window, { key: "Enter" }); // Enter advances to the next pair

    expect(f).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("confirms a mouse-selected pick with Enter", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.click(screen.getByText(/B WINS/));
    fireEvent.keyDown(window, { key: "Enter" });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(sentWinner(f)).toBe("b");
  });

  it("suspends all vote shortcuts while the image lightbox is open", () => {
    vi.mocked(useImageModal).mockReturnValue({ isOpen: true, open: vi.fn() });
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    // A keypress that would normally record a vote must be swallowed — it was
    // meant for the modal (Esc/zoom), not the booth.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "s" }); // skip must not fire either

    expect(f).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  // ---- tiered / sidebar dimension voting (web-launch-017 → web-launch-021) ----

  it("shows the optional dimension chips (with full names + explanations) in the sidebar on a normal round", () => {
    render(<Booth pair={makePair("p1")} />);
    expect(screen.getByLabelText(/optional dimension verdicts/)).toBeTruthy();
    // five dimensions × three verdicts = fifteen chip buttons, full display names
    expect(screen.getByLabelText("Lighting A better")).toBeTruthy();
    expect(screen.getByLabelText("Materials equal")).toBeTruthy();
    expect(screen.getByLabelText("Render A better")).toBeTruthy(); // fifth dimension
    // each row carries its one-line gloss
    expect(screen.getByText(/which is lit better\?/)).toBeTruthy();
    expect(screen.getByText(/materials & surfaces/)).toBeTruthy();
    expect(screen.getByText(/final image quality/)).toBeTruthy();
  });

  it("records a sidebar chip verdict inside the atomic overall vote submission", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    // Chips are clicked in the sidebar; the vote key is pressed on the arena — the
    // verdicts must still ride in the one POST.
    fireEvent.click(screen.getByLabelText("Lighting A better"));
    fireEvent.click(screen.getByLabelText("Modeling B better"));
    fireEvent.keyDown(window, { key: "ArrowLeft" }); // cast overall vote

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    const body = sentBody(f);
    expect(body.winner).toBe("a");
    expect(body.dimension).toBeUndefined(); // overall round
    expect(body.dimensions).toEqual({ light: "a", model: "b" }); // stored keys unchanged
  });

  it("toggles a chip off when its active verdict is clicked again", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.click(screen.getByLabelText("Composition equal"));
    fireEvent.click(screen.getByLabelText("Composition equal")); // clears it
    fireEvent.keyDown(window, { key: "ArrowRight" });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    expect(sentBody(f).dimensions).toBeUndefined();
  });

  it("never shows a lens round by default (opt-in preference off): records overall", async () => {
    const f = stubVoteFetch();
    // The pair carries a server-computed lens, but the preference defaults off so
    // the client ignores it — no banner, and the keypress records as overall.
    render(<Booth pair={makePair("p1", "light")} />);

    expect(screen.queryByText(/LENS ROUND/)).toBeNull();
    fireEvent.keyDown(window, { key: "ArrowLeft" });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    const body = sentBody(f);
    expect(body.winner).toBe("a");
    expect(body.dimension).toBeUndefined(); // lens ignored → overall
  });

  it("locks the sidebar during an active lens round and records the keypress as the dimension (lens on)", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1", "light")} />);

    // Opt into lens rounds via the sidebar toggle; the pair's lens now activates.
    fireEvent.click(screen.getByLabelText(/lens rounds/i));

    // Lens banner + a sidebar note explain the reframing; the chips stay visible
    // but disabled (the whole vote already counts for the dimension).
    expect(screen.getByText(/LENS ROUND/)).toBeTruthy();
    expect(screen.getByText(/counts for Lighting/)).toBeTruthy();
    expect((screen.getByLabelText("Lighting A better") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.keyDown(window, { key: "ArrowLeft" });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    const body = sentBody(f);
    expect(body.winner).toBe("a");
    expect(body.dimension).toBe("light");
    expect(body.dimensions).toBeUndefined();
  });

  it("re-enables the sidebar chips when the lens is dismissed, and records them overall (lens on)", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1", "light")} />);

    fireEvent.click(screen.getByLabelText(/lens rounds/i)); // opt in first
    // Dismissing the lens reverts to a normal overall round; chips re-enable.
    fireEvent.click(screen.getByText(/vote overall instead/));
    const chip = screen.getByLabelText("Composition A better") as HTMLButtonElement;
    expect(chip.disabled).toBe(false);

    fireEvent.click(chip);
    fireEvent.keyDown(window, { key: "ArrowRight" });

    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
    const body = sentBody(f);
    expect(body.winner).toBe("b");
    expect(body.dimension).toBeUndefined(); // reverted to overall
    expect(body.dimensions).toEqual({ comp: "a" });
  });

  it("persists the lens-rounds preference to localStorage", () => {
    render(<Booth pair={makePair("p1", "light")} />);
    expect(localStorage.getItem("bench_lens_rounds")).not.toBe("1");
    fireEvent.click(screen.getByLabelText(/lens rounds/i));
    expect(localStorage.getItem("bench_lens_rounds")).toBe("1");
  });

  it("locks the sidebar chips after the vote is cast (verdicts already sent)", async () => {
    const f = stubVoteFetch();
    render(<Booth pair={makePair("p1")} />);

    fireEvent.click(screen.getByLabelText("Lighting A better"));
    fireEvent.keyDown(window, { key: "ArrowLeft" });

    await waitFor(() => expect(screen.getByText(/NEXT PAIR/)).toBeTruthy());
    // The recorded chip stays lit but the section is disabled — no post-reveal edits.
    const chip = screen.getByLabelText("Lighting A better") as HTMLButtonElement;
    expect(chip.className).toContain("on");
    expect(chip.disabled).toBe(true);
  });

  it("toggles the task-prompt overlay from the button and hides it on demand", () => {
    render(<Booth pair={makePair("p1")} />);
    expect(screen.queryByText(/shown to both variants/i)).toBeNull();
    fireEvent.click(screen.getByText(/SHOW PROMPT/));
    expect(screen.getByText(/shown to both variants/i)).toBeTruthy();
    expect(screen.getByText(/single grey cube/i)).toBeTruthy();
    fireEvent.click(screen.getByText(/HIDE PROMPT/));
    expect(screen.queryByText(/shown to both variants/i)).toBeNull();
  });

  it("toggles the prompt overlay with the P key", () => {
    render(<Booth pair={makePair("p1")} />);
    fireEvent.keyDown(window, { key: "p" });
    expect(screen.getByText(/shown to both variants/i)).toBeTruthy();
    fireEvent.keyDown(window, { key: "p" });
    expect(screen.queryByText(/shown to both variants/i)).toBeNull();
  });

  it("hides the SHOW PROMPT control when the task has no prompt", () => {
    render(<Booth pair={{ ...makePair("p1"), prompt: "" }} />);
    expect(screen.queryByText(/SHOW PROMPT/)).toBeNull();
  });

  // ---- orbit video: blind token delivery, no identity leak ----

  it("renders both slots' orbit videos via blind token routes and leaks no run identity", () => {
    const base = makePair("blind");
    const pair: PairData = {
      ...base,
      a: { ...base.a, frames: ["/api/vote-asset/blind-a/hero.png"], orbitVideoSrc: "/api/vote-asset/blind-a/orbit.webm" },
      b: { ...base.b, frames: ["/api/vote-asset/blind-b/hero.png"], orbitVideoSrc: "/api/vote-asset/blind-b/orbit.webm" },
    };
    const { container } = render(<Booth pair={pair} />);

    // The hero still leads, so select the orbit in each slot to mount its <video>.
    screen.getAllByRole("button", { name: "show 360° orbit" }).forEach((b) => fireEvent.click(b));
    const srcs = [...container.querySelectorAll("video.render-video")].map((v) => v.getAttribute("src"));
    expect(srcs).toContain("/api/vote-asset/blind-a/orbit.webm");
    expect(srcs).toContain("/api/vote-asset/blind-b/orbit.webm");
    // Never a run id / contestant slug in any attribute we add — only opaque tokens.
    expect(container.innerHTML).not.toMatch(/sonnet|opus|gpt|gemini|claude|\/runs\//i);
  });
});

// The /gallery strip: one click votes, UNDO cancels because the POST is only sent when the toast runs out.
function OneClickBooth({ pair, onDeal }: { pair: PairData; onDeal?: () => void }) {
  return (
    <DimensionVoteProvider tokenA={pair.a.token} tokenB={pair.b.token} pairLens={pair.lens}>
      <VotePanel pair={pair} oneClick onDeal={onDeal} />
    </DimensionVoteProvider>
  );
}

describe("VotePanel one-click strip", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    refresh.mockClear();
  });

  async function armed(pair = makePair("o1")) {
    vi.useFakeTimers();
    const f = stubVoteFetch();
    const view = render(<OneClickBooth pair={pair} />);
    // jsdom lays nothing out, so no slot ever reports "loaded": the time cap unlocks the buttons.
    act(() => vi.advanceTimersByTime(SLOTS_LOADED_CAP_MS));
    return { f, view };
  }
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

  it("keeps the verdict buttons locked until both sides have loaded", () => {
    vi.useFakeTimers();
    const f = stubVoteFetch();
    render(<OneClickBooth pair={makePair("o0")} />);
    expect((screen.getByText(/A WINS/) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    act(() => vi.advanceTimersByTime(UNDO_MS + 100));
    expect(f).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(SLOTS_LOADED_CAP_MS));
    expect((screen.getByText(/A WINS/) as HTMLButtonElement).disabled).toBe(false);
  });

  it("one click records exactly one vote, after the UNDO window, then deals the next pair", async () => {
    const { f } = await armed();
    expect(screen.queryByText(/SUBMIT/)).toBeNull();

    fireEvent.click(screen.getByText(/A WINS/));
    expect(screen.getByText(/Voted A/)).toBeTruthy();
    expect(screen.getByText("UNDO")).toBeTruthy();
    expect(f).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(UNDO_MS - 1));
    expect(f).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    await flush();

    expect(f).toHaveBeenCalledTimes(1);
    expect(sentBody(f)).toMatchObject({ token_a: "o1-a", token_b: "o1-b", winner: "a", is_side_swap: false, is_repeat: false });
    expect(refresh).toHaveBeenCalledTimes(1);

    // Stray clicks and keys after the vote cannot record a second one for the same pair.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    act(() => vi.advanceTimersByTime(UNDO_MS * 2));
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("UNDO cancels the vote: nothing is ever sent, and the buttons work again", async () => {
    const { f } = await armed();
    fireEvent.click(screen.getByText(/B WINS/));
    fireEvent.click(screen.getByText("UNDO"));
    act(() => vi.advanceTimersByTime(UNDO_MS * 3));
    await flush();
    expect(f).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText(/TIE/));
    act(() => vi.advanceTimersByTime(UNDO_MS));
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(sentWinner(f)).toBe("tie");
  });

  it("keys vote the same way as clicks (and BOTH BAD is recorded as both_bad)", async () => {
    const { f } = await armed();
    fireEvent.keyDown(window, { key: "x" });
    act(() => vi.advanceTimersByTime(UNDO_MS));
    await flush();
    expect(sentWinner(f)).toBe("both_bad");
  });

  it("leaving the page inside the UNDO window still sends the vote once (keepalive)", async () => {
    const { f, view } = await armed();
    fireEvent.click(screen.getByText(/A WINS/));
    expect(f).not.toHaveBeenCalled();
    view.unmount();
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][1].keepalive).toBe(true);
    expect(sentWinner(f)).toBe("a");
    act(() => vi.advanceTimersByTime(UNDO_MS * 2));
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a failed send brings the buttons back with the error", async () => {
    const { f } = await armed();
    f.mockResolvedValueOnce({ ok: false, json: async () => ({ error: "pair expired — reload" }) });
    fireEvent.click(screen.getByText(/A WINS/));
    act(() => vi.advanceTimersByTime(UNDO_MS));
    await flush();
    expect(screen.getByText(/pair expired/)).toBeTruthy();
    expect((screen.getByText(/A WINS/) as HTMLButtonElement).disabled).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("a pair change during the toast sends the held vote exactly once, for the OLD pair", async () => {
    const { f, view } = await armed(makePair("old"));
    fireEvent.click(screen.getByText(/A WINS/));
    expect(f).not.toHaveBeenCalled();

    view.rerender(<OneClickBooth pair={makePair("new")} />);
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(sentBody(f)).toMatchObject({ token_a: "old-a", token_b: "old-b", winner: "a" });
    expect(screen.queryByText(/Voted/)).toBeNull();

    act(() => vi.advanceTimersByTime(UNDO_MS * 3));
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("disables SKIP while a vote is held", async () => {
    const onDeal = vi.fn();
    vi.useFakeTimers();
    stubVoteFetch();
    render(<OneClickBooth pair={makePair("s1")} onDeal={onDeal} />);
    act(() => vi.advanceTimersByTime(SLOTS_LOADED_CAP_MS));
    const skip = () => screen.getByText(/SKIP/, { selector: "button" }) as HTMLButtonElement;
    expect(skip().disabled).toBe(false);
    fireEvent.click(screen.getByText(/A WINS/));
    expect(skip().disabled).toBe(true);
    fireEvent.click(skip());
    fireEvent.keyDown(window, { key: "s" });
    expect(onDeal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("UNDO"));
    expect(skip().disabled).toBe(false);
    fireEvent.click(skip());
    expect(onDeal).toHaveBeenCalledTimes(1);
  });

  it("deals the next pair through onDeal (not a page refresh) after the vote is sent", async () => {
    const onDeal = vi.fn();
    vi.useFakeTimers();
    const f = stubVoteFetch();
    render(<OneClickBooth pair={makePair("d1")} onDeal={onDeal} />);
    act(() => vi.advanceTimersByTime(SLOTS_LOADED_CAP_MS));
    fireEvent.click(screen.getByText(/TIE/));
    act(() => vi.advanceTimersByTime(UNDO_MS));
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(onDeal).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("tags the vote source=gallery and otherwise sends what the SUBMIT flow sends", async () => {
    const { f } = await armed(makePair("g1"));
    fireEvent.click(screen.getByText(/A WINS/));
    act(() => vi.advanceTimersByTime(UNDO_MS));
    await flush();
    const strip = sentBody(f);
    cleanup();
    vi.useRealTimers();
    const f2 = stubVoteFetch();
    render(<Booth pair={makePair("g1")} />);
    fireEvent.click(screen.getByText(/A WINS/));
    fireEvent.click(screen.getByText(/SUBMIT/));
    await waitFor(() => expect(f2).toHaveBeenCalledTimes(1));
    const normal = sentBody(f2);
    expect(strip.source).toBe("gallery");
    expect(normal).not.toHaveProperty("source");
    const { source: _s, ...rest } = strip;
    expect(rest).toEqual(normal);
  });

  it("keys only vote while the strip is on screen, or after the last click landed inside it", async () => {
    let io: (e: { isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: typeof io) {
          io = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const { f, view } = await armed(makePair("k1"));
    // scrolled away: a stray key does nothing
    act(() => io([{ isIntersecting: false }]));
    fireEvent.keyDown(window, { key: "x" });
    act(() => vi.advanceTimersByTime(UNDO_MS));
    await flush();
    expect(f).not.toHaveBeenCalled();
    // a click inside the strip makes the keys live even while it is off screen
    fireEvent.pointerDown(view.container.querySelector(".arena-col")!);
    fireEvent.keyDown(window, { key: "x" });
    act(() => vi.advanceTimersByTime(UNDO_MS));
    await flush();
    expect(sentWinner(f)).toBe("both_bad");
  });

  it("resumes after a page restored from the back/forward cache: toast cleared, next pair dealt", async () => {
    const onDeal = vi.fn();
    vi.useFakeTimers();
    const f = stubVoteFetch();
    render(<OneClickBooth pair={makePair("b1")} onDeal={onDeal} />);
    act(() => vi.advanceTimersByTime(SLOTS_LOADED_CAP_MS));
    fireEvent.click(screen.getByText(/A WINS/));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(f).toHaveBeenCalledTimes(1);
    act(() => {
      const e = new Event("pageshow") as PageTransitionEvent;
      Object.defineProperty(e, "persisted", { value: true });
      window.dispatchEvent(e);
    });
    expect(screen.queryByText(/Voted/)).toBeNull();
    expect(onDeal).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("VotePanel phone dock", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("is put away while the booth is off screen and returns with it", () => {
    let report: (entries: { isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: typeof report) {
          report = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    render(<Booth pair={makePair("dock")} />);
    const dock = () => document.querySelector(".votebar-top")!;
    expect(dock().classList.contains("dock-away")).toBe(false);
    act(() => report([{ isIntersecting: false }]));
    expect(dock().classList.contains("dock-away")).toBe(true);
    act(() => report([{ isIntersecting: true }]));
    expect(dock().classList.contains("dock-away")).toBe(false);
  });
});
