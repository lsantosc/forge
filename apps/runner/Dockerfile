FROM oven/bun:1.4.0 AS base
USER root
RUN apt-get update && apt-get dist-upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends git python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS build
COPY --from=node:24.24.0-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY skills/ skills/
COPY apps/runner/catalog.ts apps/runner/install-skills.ts apps/runner/
RUN bun apps/runner/install-skills.ts
COPY package.json bun.lock nx.json ./
COPY scripts/check-lock.ts scripts/
COPY apps/ apps/
COPY packages/ packages/
RUN bun install --frozen-lockfile && bun run nx run @forge/runner:build \
    && bun build apps/runner/index.ts --target=bun --outfile=apps/runner/dist/index.js

FROM base
COPY --from=docker:28.5.2-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build /app/skills/ skills/
COPY --from=build /app/apps/runner/dist/tlc/ apps/runner/dist/tlc/
COPY --from=build /app/apps/runner/dist/index.js apps/runner/dist/
USER bun
CMD ["bun", "apps/runner/dist/index.js"]
