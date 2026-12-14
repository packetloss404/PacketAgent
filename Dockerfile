# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
WORKDIR /app
COPY . .
RUN npm run build:web
RUN npm run build:server
RUN npm run typecheck
RUN npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=8484 \
    PACKETAGENT_STORE=sqlite \
    PACKETAGENT_DB_PATH=/app/data/packetagent.sqlite \
    PACKETAGENT_SANDBOX_DRIVER=docker \
    PACKETAGENT_ARTIFACT_SERVING_ENABLED=false

WORKDIR /app
RUN groupadd --system packetagent \
  && useradd --system --gid packetagent --home-dir /app packetagent \
  && mkdir -p /app/data/artifacts \
  && chown -R packetagent:packetagent /app

COPY --from=build --chown=packetagent:packetagent /app/package.json /app/package-lock.json ./
COPY --from=build --chown=packetagent:packetagent /app/node_modules ./node_modules
COPY --from=build --chown=packetagent:packetagent /app/src ./src
COPY --from=build --chown=packetagent:packetagent /app/dist ./dist
COPY --from=build --chown=packetagent:packetagent /app/web/dist ./web/dist

USER packetagent
EXPOSE 8484
# Liveness: the process must answer HTTP within the timeout. A wedged event
# loop (the failure mode recorded in HANDOFF.md) now marks the container
# unhealthy instead of silently serving nothing.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8484) + '/api/health/live', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
VOLUME ["/app/data"]
CMD ["node", "--enable-source-maps", "dist/server.js"]
