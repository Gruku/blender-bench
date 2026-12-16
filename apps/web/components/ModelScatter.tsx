"use client";
import { useState } from "react";
import {
  type ModelPoint,
  type MetricKey,
  METRICS,
  metricDef,
  makeScale,
  niceDomain,
  ratingDomain,
  axisTicks,
} from "@/lib/modelStats";
import { providerColor, providerForContestant } from "@/lib/contestantLabel";

/**
 * Standard LLM-benchmark scatter: each model is one point, x = a chosen metric
 * (cost / time / tool-calls), y = its Bradley–Terry rating. A metric switcher
 * flips the x-axis (the "Entered" view is the progress view: when each model first ran against its rating); hovering a point
 * highlights it and shows exact values, and a vertical whisker marks each rating's 90% interval.
 *
 * Design (adapted to the leaderboard's Blender-2.8 dark chrome): point color
 * identifies the model provider, with the active providers listed in a legend.
 * Rated models plot in the field; models with no decisive votes
 * yet have no rating to place on y, so they sit in a distinct "unrated" lane
 * below the axis (hollow markers, still positioned by the metric and hoverable)
 * rather than being dropped silently. The leaderboard table above is the
 * data-table view of these same numbers.
 */

const W = 720;
const ML = 58;
const MR = 36;
const PLOT_TOP = 20;
const PLOT_BOTTOM = 228;
const X_TICK_Y = 246;

const C = {
  grid: "#3a3d42",
  axis: "#5c5f65",
  tick: "#9a9a9a",
  caption: "#cfd0d2",
  ring: "#1d1d1d",
  label: "#cfd0d2",
};

export default function ModelScatter({ points }: { points: ModelPoint[] }) {
  const [metric, setMetric] = useState<MetricKey>("cost");
  const [hover, setHover] = useState<string | null>(null);
  const def = metricDef(metric);

  // Split by whether the metric and the rating are available for this view.
  const withX = points.filter((p) => def.get(p) !== null);
  const ranked = withX.filter((p) => p.rating !== null);
  const unranked = withX.filter((p) => p.rating === null);
  const missing = points.length - withX.length;

  const xVals = withX.map((p) => def.get(p)!);
  const xDomain = niceDomain(xVals, def.log);
  const yDomain = ratingDomain(ranked.flatMap((p) => (p.interval ? [p.rating!, p.interval.lo, p.interval.hi] : [p.rating!])));

  const hasLane = unranked.length > 0;
  const laneLabelY = PLOT_BOTTOM + 42;
  const laneY = PLOT_BOTTOM + 60;
  const captionY = hasLane ? laneY + 30 : X_TICK_Y + 32;
  const H = captionY + 14;

  // Rounded so the server and the browser print identical SVG coordinates (log10 differs in the last digit between them).
  const px = (n: number) => Math.round(n * 100) / 100;
  const xRaw = makeScale(xDomain, [ML, W - MR], def.log);
  const yRaw = makeScale(yDomain, [PLOT_BOTTOM, PLOT_TOP]);
  const xScale = (v: number) => px(xRaw(v));
  const yScale = (v: number) => px(yRaw(v));

  const xTicks = axisTicks(xDomain, 4, def.log);
  const yTicks = axisTicks(yDomain, 4);
  const showLabels = ranked.length <= 8;
  const providers = Array.from(
    new Set(points.map((p) => providerForContestant(p.slug) ?? "Other")),
  ).sort((a, b) => a.localeCompare(b));

  const tooltipFor = (slug: string | null) => (slug ? points.find((p) => p.slug === slug) ?? null : null);
  const tip = tooltipFor(hover);

  // Pixel position (viewBox units) of the hovered mark, for the HTML tooltip.
  let tipX = 0;
  let tipY = 0;
  let tipBelow = false;
  if (tip && def.get(tip) !== null) {
    tipX = xScale(def.get(tip)!);
    tipY = tip.rating !== null ? yScale(tip.rating) : laneY;
    tipBelow = tipY < PLOT_TOP + 48;
  }

  return (
    <div className="ms">
      <div className="ms-switch" role="tablist" aria-label="scatter x-axis metric">
        {METRICS.map((m) => (
          <button
            key={m.key}
            role="tab"
            aria-selected={m.key === metric}
            className={m.key === metric ? "b8-wg on" : "b8-wg"}
            onClick={() => setMetric(m.key)}
          >
            {m.label}
          </button>
        ))}
        <span className="ms-legend">
          {providers.map((provider) => (
            <span className="ms-provider-key" key={provider}>
              <span className="ms-key" style={{ background: providerColor(provider === "Other" ? null : provider) }} />
              {provider}
            </span>
          ))}
          <span className="ms-key unrated" /> unrated
        </span>
      </div>

      <div className="ms-plot">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          width="100%"
          role="img"
          aria-label={`${def.label} versus rating — ${ranked.length} rated model${ranked.length === 1 ? "" : "s"} plotted, ${unranked.length} unrated`}
        >
          {/* y gridlines + rating ticks */}
          {yTicks.map((t, i) => {
            const y = yScale(t);
            return (
              <g key={`y${i}`}>
                <line x1={ML} y1={y} x2={W - MR} y2={y} stroke={C.grid} strokeWidth={1} />
                <text x={ML - 8} y={y + 3} textAnchor="end" fontSize={11} fill={C.tick}>
                  {Math.round(t)}
                </text>
              </g>
            );
          })}
          {/* x gridlines + metric ticks (shared by plot and unrated lane) */}
          {xTicks.map((t, i) => {
            const x = xScale(t);
            return (
              <g key={`x${i}`}>
                <line x1={x} y1={PLOT_TOP} x2={x} y2={PLOT_BOTTOM} stroke={C.grid} strokeWidth={1} />
                <text x={x} y={X_TICK_Y} textAnchor="middle" fontSize={11} fill={C.tick}>
                  {def.format(t)}
                </text>
              </g>
            );
          })}
          {/* axes */}
          <line x1={ML} y1={PLOT_TOP} x2={ML} y2={PLOT_BOTTOM} stroke={C.axis} strokeWidth={1.5} />
          <line x1={ML} y1={PLOT_BOTTOM} x2={W - MR} y2={PLOT_BOTTOM} stroke={C.axis} strokeWidth={1.5} />

          {/* y-axis title (rotated) */}
          <text
            x={16}
            y={(PLOT_TOP + PLOT_BOTTOM) / 2}
            textAnchor="middle"
            fontSize={11}
            fill={C.caption}
            transform={`rotate(-90 16 ${(PLOT_TOP + PLOT_BOTTOM) / 2})`}
          >
            Bradley–Terry rating
          </text>

          {/* unrated lane */}
          {hasLane && (
            <>
              <line
                x1={ML}
                y1={laneLabelY - 12}
                x2={W - MR}
                y2={laneLabelY - 12}
                stroke={C.grid}
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              <text x={ML} y={laneLabelY} fontSize={10.5} fill={C.tick} letterSpacing="0.06em">
                UNRATED — no decisive votes yet
              </text>
              {unranked.map((p) => {
                const x = xScale(def.get(p)!);
                const on = hover === p.slug;
                const color = providerColor(providerForContestant(p.slug));
                return (
                  <g
                    key={p.slug}
                    onMouseEnter={() => setHover(p.slug)}
                    onMouseLeave={() => setHover(null)}
                  >
                    <circle cx={x} cy={laneY} r={13} fill="transparent" />
                    <circle
                      cx={x}
                      cy={laneY}
                      r={on ? 6 : 5}
                      fill={on ? color : "none"}
                      stroke={color}
                      strokeWidth={on ? 2.4 : 1.8}
                    />
                  </g>
                );
              })}
            </>
          )}

          {/* rating intervals (90% bootstrap) behind the dots */}
          {ranked.map((p) => {
            if (!p.interval) return null;
            const x = xScale(def.get(p)!);
            const color = providerColor(providerForContestant(p.slug));
            const y1 = Math.max(PLOT_TOP, yScale(p.interval.hi));
            const y2 = Math.min(PLOT_BOTTOM, yScale(p.interval.lo));
            return <line key={`iv-${p.slug}`} x1={x} y1={y1} x2={x} y2={y2} stroke={color} strokeOpacity={0.55} strokeWidth={2} />;
          })}

          {/* rated points */}
          {ranked.map((p) => {
            const x = xScale(def.get(p)!);
            const y = yScale(p.rating!);
            const on = hover === p.slug;
            const color = providerColor(providerForContestant(p.slug));
            // Flip the label to the left of the dot near the right edge so long
            // model names don't run off the plot.
            const flip = x > W - MR - 150;
            return (
              <g
                key={p.slug}
                onMouseEnter={() => setHover(p.slug)}
                onMouseLeave={() => setHover(null)}
              >
                <circle cx={x} cy={y} r={14} fill="transparent" />
                <circle
                  cx={x}
                  cy={y}
                  r={on ? 7 : 5}
                  fill={color}
                  stroke={on ? C.label : C.ring}
                  strokeWidth={on ? 2.5 : 2}
                />
                {(showLabels || on) && (
                  <text
                    x={flip ? x - 10 : x + 10}
                    y={y + 4}
                    textAnchor={flip ? "end" : "start"}
                    fontSize={11}
                    fill={C.label}
                    fontWeight={on ? 700 : 400}
                  >
                    {p.label}
                  </text>
                )}
              </g>
            );
          })}

          {/* x-axis caption */}
          <text x={(ML + W - MR) / 2} y={captionY} textAnchor="middle" fontSize={11.5} fill={C.caption}>
            {def.axisLabel}
          </text>
        </svg>

        {tip && (
          <div
            className="ms-tip"
            style={{
              left: `${(tipX / W) * 100}%`,
              top: `${(tipY / H) * 100}%`,
              transform: tipBelow
                ? "translate(-50%, 14px)"
                : "translate(-50%, calc(-100% - 14px))",
            }}
          >
            <b style={{ color: providerColor(providerForContestant(tip.slug)) }}>{tip.label}</b>
            <span>rating {tip.rating === null ? "unrated" : tip.rating}</span>
            {tip.interval && (
              <span>
                90% interval {tip.interval.lo}–{tip.interval.hi}
              </span>
            )}
            {tip.firstRunDay !== null && <span>first run {metricDef("entered").format(tip.firstRunDay)}</span>}
            <span>cost {tip.avgCost === null ? "—" : metricDef("cost").format(tip.avgCost)}</span>
            <span>time {tip.avgDurationS === null ? "—" : metricDef("time").format(tip.avgDurationS)}</span>
            <span>calls {tip.avgCalls === null ? "—" : metricDef("calls").format(tip.avgCalls)}</span>
            <span className="ms-tip-runs">{tip.runs} run{tip.runs === 1 ? "" : "s"} · {tip.votes} vote{tip.votes === 1 ? "" : "s"}</span>
          </div>
        )}
      </div>

      {(ranked.length === 0 || missing > 0) && (
        <div className="ms-note">
          {ranked.length === 0 && "No rated models yet — cast decisive votes to plot the field. "}
          {missing > 0 && `${missing} model${missing === 1 ? "" : "s"} without ${def.label.toLowerCase()} data omitted.`}
        </div>
      )}
    </div>
  );
}
