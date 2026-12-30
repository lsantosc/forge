FROM oven/bun:1.4.0 AS build
COPY --from=node:24.24.0-bookworm-slim /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY package.json bun.lock nx.json ./
COPY scripts/check-lock.ts scripts/
COPY apps/ apps/
COPY packages/ packages/
RUN bun install --frozen-lockfile \
    && bun run nx run-many -t build -p @forge/api @forge/workflow-worker --output-style=static

FROM oven/bun:1.4.0 AS production
WORKDIR /app
# Runtime peers are explicit workspace dependencies. Omit unused peers of Better Auth, including Next and Drizzle Kit.
RUN --mount=from=build,source=/app,target=/workspace \
    cd /workspace && cp --parents package.json bun.lock scripts/check-lock.ts \
        apps/*/package.json packages/*/package.json /app \
    && cd /app && bun install --frozen-lockfile --production --omit=peer \
        --filter @forge/api --filter @forge/workflow-worker --filter @forge/artifacts \
        --filter @forge/db --filter @forge/contracts \
    && rm -rf scripts bun.lock

FROM oven/bun:1.4.0
USER root
RUN apt-get update && apt-get dist-upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=production /app/ ./
COPY --from=build /app/apps/api/dist/ apps/api/dist/
COPY --from=build /app/apps/workflow-worker/dist/ apps/workflow-worker/dist/
COPY --from=build /app/packages/artifacts/dist/ packages/artifacts/dist/
COPY --from=build /app/packages/contracts/dist/ packages/contracts/dist/
COPY --from=build /app/packages/db/dist/ packages/db/dist/
COPY packages/db/migrate.ts packages/db/
COPY packages/db/migrations/ packages/db/migrations/
USER bun
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["bun", "apps/api/dist/index.js"]
