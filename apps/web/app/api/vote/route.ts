import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { listRuns, type RunSummary } from "@/lib/runsData";
import { listRatingVotes } from "@/lib/ratingVotes";
import { appendVote, votesPerRun, type VoteRecord, type VoteWinner } from "@/lib/votesData";
import { buildStandings, rankByRating } from "@/lib/standings";
import { resolveToken } from "@/lib/voteTokens";
import { contestantLabel } from "@/lib/contestantLabel";
import { isVoteDimension, parseDimensions, overallVotes } from "@/lib/dimensions";
import { isSessionId, sanitizeEmbedHost } from "@/lib/embed";

export const dynamic = "force-dynamic";

const WINNERS: VoteWinner[] = ["a", "b", "tie", "both_bad"];

function bad(msg: string) {
  return NextResponse.json({ error: msg }, { status: 400 });
}

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return bad("invalid json");
  }

  const tokenA = body.token_a;
  const tokenB = body.token_b;
  const winner = body.winner;
  if (typeof tokenA !== "string" || typeof tokenB !== "string") return bad("missing tokens");
  if (typeof winner !== "string" || !WINNERS.includes(winner as VoteWinner)) return bad("bad winner");

  // Tiered voting (web-launch-017). Both fields are optional and strictly
  // pre-reveal by construction: names are only returned in this POST's response,
  // so a client cannot cast dimension signal after seeing the reveal — there is
  // no second submission path for a pair. Reject only malformed shapes here.
  //  - `dimension`: a lens round records the one-keypress verdict as a dimension.
  //  - `dimensions`: optional chip verdicts; unknown keys / bad verdicts dropped.
  let dimension: VoteRecord["dimension"];
  if (body.dimension !== undefined) {
    if (!isVoteDimension(body.dimension) && body.dimension !== "overall") return bad("bad dimension");
    dimension = body.dimension as VoteRecord["dimension"];
  }
  if (body.dimensions !== undefined && (typeof body.dimensions !== "object" || Array.isArray(body.dimensions))) {
    return bad("bad dimensions");
  }
  const dimensions = parseDimensions(body.dimensions);

  // Resolve opaque tokens back to run ids (before touching cookies/fs).
  const runA = resolveToken(tokenA);
  const runB = resolveToken(tokenB);
  if (!runA || !runB) return bad("pair expired — reload");
  if (runA === runB) return bad("run ids must differ");

  const runs = listRuns();
  const byId = new Map(runs.map((r) => [r.id, r]));
  const a = byId.get(runA);
  const b = byId.get(runB);
  if (!a || !b) return bad("unknown run");
  if (a.task !== b.task) return bad("pair must share a task");

  // Embedded votes (iframe on another site) keep their own cookie: it must be SameSite=None; Secure; Partitioned to
  // survive in a third-party frame, and the first-party cookie would not be sent there anyway. When the browser
  // blocks it, the client's stored voter id (session_hint) keeps the voter's session stable; else a fresh id.
  const embed = body.source === "embed";
  const cookieName = embed ? "bench_embed_session" : "bench_session";
  const store = await cookies();
  let session = store.get(cookieName)?.value;
  const setCookie = !session;
  if (!session) session = embed && isSessionId(body.session_hint) ? body.session_hint : randomUUID();
  const embedHost = embed ? sanitizeEmbedHost(body.embed_host) : undefined;

  const isSideSwap = body.is_side_swap === true;
  const vote: VoteRecord = {
    ts: new Date().toISOString(),
    task: a.task,
    run_a: runA,
    run_b: runB,
    winner: winner as VoteWinner,
    rater: "public",
    session,
    presented_order: isSideSwap ? "ba" : "ab",
    is_repeat: body.is_repeat === true,
    is_side_swap: isSideSwap,
    // Omit when overall/empty so the on-disk shape matches pre-tiered votes.
    ...(dimension && dimension !== "overall" ? { dimension } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(embed ? { source: "embed" as const, ...(embedHost ? { embed_host: embedHost } : {}) } : {}),
    // The /gallery one-click strip: same record as /vote, tagged so its votes can be told apart later.
    ...(body.source === "gallery" ? { source: "gallery" as const } : {}),
  };

  try {
    appendVote(vote);
  } catch {
    return NextResponse.json({ error: "could not record vote" }, { status: 500 });
  }

  // Reveal: names + refreshed leaderboard stats (this vote included). Rank comes
  // from the same standings the leaderboard uses — no client-side fit. Only
  // overall votes feed the reveal's rating/rank/tally so lens & chip games never
  // move the main ladder (they surface in the "BY DIMENSION" section instead).
  const overall = overallVotes(listRatingVotes(runs));
  const { rows } = buildStandings(runs, overall);
  const ratingByContestant = new Map(rows.map((r) => [r.contestant, r.rating]));
  const rankByContestant = rankByRating(rows);
  const tally = votesPerRun(overall);

  const slotReveal = (run: RunSummary) => {
    const t = tally.get(run.id) ?? { w: 0, l: 0, t: 0 };
    return {
      contestant: contestantLabel(run.contestant),
      rank: rankByContestant.get(run.contestant) ?? null,
      rating: ratingByContestant.get(run.contestant) ?? null,
      wlt: { w: t.w, l: t.l, t: t.t },
      done: run.doneDeclared,
      cost: run.costUsd,
    };
  };

  const res = NextResponse.json({
    winner: vote.winner,
    a: slotReveal(a),
    b: slotReveal(b),
  });
  if (setCookie) {
    res.cookies.set(cookieName, session, {
      httpOnly: true,
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
      ...(embed ? { sameSite: "none" as const, secure: true, partitioned: true } : { sameSite: "lax" as const }),
    });
  }
  return res;
}
