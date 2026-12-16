/**
 * Minimum contested (decisive a|b) games a contestant must accumulate before it
 * is RANKED on a ladder. Below the floor a contestant is still listed, styled
 * "provisional", and shown unranked — a handful of votes cannot mint a rank.
 * One constant, shared by the overall ladder (standings.ts) and the per-dimension
 * boards (dimensionStats.ts).
 */
export const VOTE_FLOOR = 5;
