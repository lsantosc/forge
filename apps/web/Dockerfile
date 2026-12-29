FROM oven/bun:1.4.0 AS build
COPY --from=node:24.24.0-bookworm-slim /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json bun.lock nx.json ./
COPY scripts/check-lock.ts scripts/
COPY apps/ apps/
COPY packages/ packages/
RUN bun install --frozen-lockfile \
    && bun run nx run @forge/web:build --output-style=static

FROM oven/bun:1.4.0
USER root
RUN apt-get update && apt-get dist-upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/apps/web/.next/standalone/ ./
COPY --from=build /app/apps/web/.next/static/ apps/web/.next/static/
RUN mkdir -p apps/web/.next/cache && chown bun:bun apps/web/.next/cache
USER bun
ENV HOSTNAME=0.0.0.0 PORT=3100 NEXT_TELEMETRY_DISABLED=1
EXPOSE 3100
CMD ["bun", "apps/web/server.js"]
