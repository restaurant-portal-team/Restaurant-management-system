# syntax=docker/dockerfile:1.10

ARG NODE_BASE=node@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d

FROM ${NODE_BASE} AS base

WORKDIR /app

RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Build tooling
FROM base AS tooling

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

RUN if [ "$(npm --version)" != "11.16.0" ]; then \
        npm install --global npm@11.16.0 \
            --ignore-scripts \
            --no-audit \
            --no-fund; \
    fi \
    && test "$(npm --version)" = "11.16.0" \
    && npm cache clean --force


# Verify approved lockfile
FROM tooling AS lockcheck

COPY package.json package-lock.json .npmrc ./
COPY tools/prisma-lock ./tools/prisma-lock

RUN node tools/prisma-lock/verify-lock.mjs


# Full dependencies for build and migrations
FROM lockcheck AS dev-deps

RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=true \
    --mount=type=cache,id=restaurant-backend-npm,target=/root/.npm,sharing=locked \
    npm ci --ignore-scripts --no-audit --no-fund


# Production-only dependencies
FROM lockcheck AS prod-deps

RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=true \
    --mount=type=cache,id=restaurant-backend-npm,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm ls --omit=dev --all > /dev/null


# Prepare application and verified Prisma engine
FROM dev-deps AS prepared

COPY prisma ./prisma
COPY scripts ./scripts
COPY prisma.config.ts nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src

ENV PRISMA_SCHEMA_ENGINE_BINARY=/opt/prisma/schema-engine

COPY --from=prisma_engine --chmod=0555 /schema-engine /opt/prisma/schema-engine

RUN node tools/prisma-lock/engine-verify.mjs \
    && node node_modules/prisma/build/index.js generate \
    && node tools/prisma-lock/verify-install.mjs

# CI quality checks
# CI quality checks
FROM prepared AS ci-check

WORKDIR /workspace

RUN mv /app /workspace/backend

WORKDIR /workspace/backend

COPY . .

RUN --network=none npm run lint \
    && npm run typecheck \
    && npm test \
    && npm run build

# Compile NestJS
FROM prepared AS build

RUN npm run build


# ==============================
# Migration image
# ==============================
FROM prepared AS migration

RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /opt/yarn-v* \
    && rm -f /usr/local/bin/npm \
             /usr/local/bin/npx \
             /usr/local/bin/corepack \
             /usr/local/bin/yarn \
             /usr/local/bin/yarnpkg

USER 1000:1000

CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]


# ==============================
# Production runtime
# ==============================
FROM base AS runtime

ENV NODE_ENV=production \
    PORT=3000

RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /opt/yarn-v* \
    && rm -f /usr/local/bin/npm \
             /usr/local/bin/npx \
             /usr/local/bin/corepack \
             /usr/local/bin/yarn \
             /usr/local/bin/yarnpkg

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

USER 1000:1000

EXPOSE 3000

CMD ["node", "dist/main.js"]

# ==============================
# Hardened migration candidate
# ==============================
FROM gcr.io/distroless/nodejs24-debian13@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS migration-distroless

WORKDIR /app

ENV PRISMA_SCHEMA_ENGINE_BINARY=/opt/prisma/schema-engine

COPY --from=prepared /app/ /app/
COPY --from=prepared /opt/prisma/schema-engine /opt/prisma/schema-engine

USER 65532:65532

CMD ["node_modules/prisma/build/index.js", "migrate", "deploy"]

# ==============================
# Hardened Distroless runtime
# ==============================
FROM gcr.io/distroless/nodejs24-debian13@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS runtime-distroless

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

USER 65532:65532

EXPOSE 3000

CMD ["dist/main.js"]