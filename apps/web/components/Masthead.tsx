import { Suspense } from "react";
import Link from "next/link";
import { newestContestant } from "@/lib/runsData";
import { contestantLabel } from "@/lib/contestantLabel";
import { yieldToFlush } from "@/lib/yieldToFlush";

export type NavKey = "home" | "leaderboard" | "models" | "gallery" | "sandbox" | "tasks" | "vote" | "runs" | "about" | "evals" | "tx" | "splats";

const ITEMS: { key: NavKey; href: string; label: string }[] = [
  { key: "home", href: "/", label: "Home" },
  { key: "leaderboard", href: "/leaderboard", label: "Leaderboard" },
  { key: "models", href: "/models", label: "Models" },
  { key: "gallery", href: "/gallery", label: "Gallery" },
  { key: "sandbox", href: "/sandbox", label: "Sandbox" },
  { key: "tasks", href: "/tasks", label: "Tasks" },
  { key: "vote", href: "/vote", label: "Vote!" },
  { key: "runs", href: "/runs", label: "Runs" },
  { key: "about", href: "/about", label: "About" },
];

/** Scanning every run for the newest contestant is the slowest cold read on any page;
 *  it streams in after the masthead and the page shell instead of blocking them. */
async function ArenaTicker() {
  await yieldToFlush();
  const newest = newestContestant();
  if (!newest) return null;
  return (
    <div style={{ fontSize: 11 }}>
      {contestantLabel(newest)} has entered the arena <span className="new">NEW!</span>
    </div>
  );
}

export default function Masthead({ active }: { active: NavKey }) {
  const items = process.env.BENCH_DEV === "1"
    ? [...ITEMS, { key: "evals" as NavKey, href: "/dev/evals", label: "EVAL LAB" }, { key: "tx" as NavKey, href: "/dev/tasks", label: "TX EDIT" }, { key: "splats" as NavKey, href: "/dev/splats", label: "SPLATS" }]
    : ITEMS;
  return (
    <>
      <div className="logo">
        BLENDER-<span className="free">BENCH</span>
      </div>
      <div className="tag">
        ~ same prompt, different LLM &mdash; every model gets the same brief in Blender, you judge the render ~
      </div>
      <div className="nav">
        {items.map((item) =>
          item.key === active ? (
            <Link prefetch={false} key={item.key} href={item.href} className="here" aria-current="page">
              {item.label}
            </Link>
          ) : (
            <Link prefetch={false} key={item.key} href={item.href}>
              {item.label}
            </Link>
          ),
        )}
      </div>
      <Suspense fallback={null}>
        <ArenaTicker />
      </Suspense>
    </>
  );
}
