# syntax=docker/dockerfile:1
# Blender-Bench C+E web app — Next.js standalone runtime image.
# Reads runs from BENCH_RUNS_DIR and writes votes to BENCH_DATA_DIR/votes.jsonl;
# both are mounted volumes at runtime (see deploy/docker-compose.yml).

# ── deps ─────────────────────────────────────────────────────────────────────
FROM node:20-bookworm-slim AS deps
WORKDIR /app
# patches/ must be present before `npm ci`: its postinstall runs patch-package, which applies the
# PlayCanvas Jacobian-clamp fix the SPLAT view needs (a missing patch dir would silently skip it).
COPY package.json package-lock.json ./
COPY patches ./patches
COPY scripts/check-playcanvas-patch.mjs ./scripts/check-playcanvas-patch.mjs
RUN npm ci && node scripts/check-playcanvas-patch.mjs

# ── build ────────────────────────────────────────────────────────────────────
FROM node:20-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# All data pages are force-dynamic (nothing prerenders over runs/), but point the
# data envs at empty dirs so any incidental build-time read sees an empty — not a
# missing — directory.
ENV BENCH_RUNS_DIR=/tmp/empty-runs
ENV BENCH_DATA_DIR=/tmp/empty-data
ENV BENCH_TASKS_DIR=/tmp/empty-tasks
RUN mkdir -p /tmp/empty-runs /tmp/empty-data /tmp/empty-tasks && npm run build

# ── runtime ──────────────────────────────────────────────────────────────────
FROM node:20-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# Data locations (bind-mounted at runtime). BENCH_DEV is deliberately NOT set —
# it would expose the /api/dev/* write routes.
ENV BENCH_RUNS_DIR=/data/runs
ENV BENCH_DATA_DIR=/data/votes
ENV BENCH_TASKS_DIR=/data/tasks

RUN groupadd -g 1001 nodejs && useradd -u 1001 -g nodejs -m nextjs

# Standalone output: server.js + minimal node_modules at the root, static assets
# under .next/static.
COPY --from=build --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=build --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=build --chown=nextjs:nodejs /app/public ./public

USER nextjs
EXPOSE 3000
CMD ["node", "server.js"]
