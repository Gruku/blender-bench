import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";

/** @type {import('next').NextConfig} */
const nextConfig = (phase) => ({
  // Keep the long-running dev server isolated from `next build`. Both commands
  // otherwise write to .next, so a production build can remove dev-only assets
  // (including route CSS) while the server is still trying to serve them.
  // BENCH_NEXT_DIST_DIR gives a local production Eval Lab a folder of its own, so its BENCH_DEV build
  // never mixes with a site build or with the dev server's files: dev-stack.ps1 -Prod uses .next-lab,
  // the dev station (bench-runner station) alternates .next-station-a / -b so a rebuild never touches
  // the build that is serving.
  distDir: process.env.BENCH_NEXT_DIST_DIR || (phase === PHASE_DEVELOPMENT_SERVER ? ".next-dev" : ".next"),

  // Emit a self-contained server bundle (.next/standalone) for a lean Docker
  // runtime image — see apps/web/Dockerfile. Local builds named by BENCH_NEXT_DIST_DIR are served
  // with `next start` and skip that copy.
  output: process.env.BENCH_NEXT_DIST_DIR ? undefined : "standalone",

  // Put <title>, description and preview tags in <head> for every visitor. Next otherwise streams them into <body>
  // for browsers and Googlebot, where a crawler may miss them (or read an icon's SVG <title> instead).
  htmlLimitedBots: /.*/,

  // Decoder wasm lives under /decoders/r<three revision>/, so the URL changes whenever
  // the files could: safe to cache for a year.
  // Pages Router API routes (pages/api/dev/runner-publish.ts, the one route that
  // needs the real socket address) run in the "api-node" layer, where the
  // `server-only` package throws on import. Those routes are server code by
  // definition, so the guard is a no-op there; App Router layers keep it.
  // Next externalizes node_modules for that layer, so a resolve alias never
  // applies: intercept the external instead and make it an empty object, which
  // needs no file at runtime (so the standalone Docker build is unaffected).
  webpack(config, { isServer }) {
    if (isServer) {
      const serverOnlyInApiRoutes = ({ request, contextInfo }, callback) =>
        request === "server-only" && contextInfo?.issuerLayer === "api-node"
          ? callback(null, "var {}")
          : callback();
      const existing = config.externals ?? [];
      config.externals = [serverOnlyInApiRoutes, ...(Array.isArray(existing) ? existing : [existing])];
    }
    return config;
  },

  async headers() {
    return [
      {
        source: "/decoders/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
});

export default nextConfig;
