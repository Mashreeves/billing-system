# =============================================================================
# WiFi Billing System - Multi-Stage Production Dockerfile (Node 20 LTS)
# Build from repository root: docker build -f deploy/Dockerfile -t wifi-billing:latest .
# =============================================================================

# Stage 1: Build Admin React + Vite + TypeScript static bundle
FROM node:20-alpine AS admin-builder
WORKDIR /app/admin
COPY admin/package.json admin/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY admin/ ./
RUN npm run build

# Stage 2: Install full backend dependencies, generate Prisma Client using the lockfile-pinned
# Prisma CLI (never `npx prisma`), and prepare an isolated pinned Prisma CLI for runtime migrations.
FROM node:20-alpine AS backend-builder
WORKDIR /app

RUN apk add --no-cache openssl

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund \
  && ./node_modules/.bin/prisma generate \
  && PRISMA_VERSION="$(node -p "require('./node_modules/prisma/package.json').version")" \
  && mkdir -p /opt/prisma-cli \
  && npm install --prefix /opt/prisma-cli --no-audit --no-fund --no-save "prisma@${PRISMA_VERSION}"

# Stage 3: Minimal production runtime (omits devDependencies like vitest/playwright)
FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache openssl curl

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev --no-audit --no-fund

# Copy generated Prisma Client and exact lockfile-pinned Prisma CLI for offline `prisma migrate deploy`
COPY --from=backend-builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=backend-builder /opt/prisma-cli /opt/prisma-cli
RUN mkdir -p ./node_modules/.bin \
  && ln -sf /opt/prisma-cli/node_modules/.bin/prisma /usr/local/bin/prisma \
  && ln -sf /opt/prisma-cli/node_modules/.bin/prisma ./node_modules/.bin/prisma

COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY --from=admin-builder /app/admin/dist ./admin/dist

# Run strictly as non-root user
RUN chown -R node:node /app /opt/prisma-cli
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/server.js"]
