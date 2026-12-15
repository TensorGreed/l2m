# syntax=docker/dockerfile:1.7
#
# Multi-stage build for the L2M web UI.
#
# - build stage installs deps + compiles the React/Vite SPA to static files.
# - runtime stage is nginx:1.31-alpine-slim serving the built dist/ over HTTP,
#   with the nginx.conf from this folder proxying /api, /webhook, /webhook-test,
#   /mcp, /v1, /a2a and /health to the upstream `api` service on port 4000 (the
#   docker-compose.yml service name). L2M_API_UPSTREAM=host:port points it
#   elsewhere (nginx-api-upstream.sh, run by the nginx image's entrypoint
#   before nginx starts). The HEALTHCHECK uses BusyBox's built-in wget, so
#   nothing is added with apk.
#
# Build:   docker build -f apps/web/Dockerfile -t l2m-web .
# Run:     docker run -p 5173:80 l2m-web
#
# Dependencies install from the committed pnpm-lock.yaml (--frozen-lockfile),
# so an image gets exactly the versions the lockfile, CI and the source SBOM
# name; a lockfile out of step with a package.json fails the build.
#
# Base images are pinned by digest (the multi-arch index, so amd64 and arm64
# builds use the same release), keeping release builds reproducible;
# Dependabot (.github/dependabot.yml) proposes digest updates weekly.

FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
WORKDIR /app
RUN npm install --global corepack@0.36.0 \
    && corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

RUN pnpm install --frozen-lockfile

COPY apps/web apps/web
COPY packages/shared packages/shared

RUN pnpm --filter @ai-orchestrator/web build

# ---------- runtime stage ----------
FROM nginx:1.31-alpine-slim@sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865 AS runtime
# `apk upgrade` brings every Alpine package of the pinned base up to the repository's patch level at build time
# (zlib, OpenSSL, BusyBox and the rest), so the image carries the security fixes Alpine has published since the
# base was tagged.
RUN apk upgrade --no-cache
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --chmod=0755 apps/web/nginx-api-upstream.sh /docker-entrypoint.d/40-l2m-api-upstream.sh
COPY --from=build /app/apps/web/dist /usr/share/nginx/html

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget --quiet --spider http://127.0.0.1/health || exit 1
