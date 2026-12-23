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

# Stage 2: Install production backend dependencies & generate Prisma Client
FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache openssl curl

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev --no-audit --no-fund \
  && npx prisma generate

COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY --from=admin-builder /app/admin/dist ./admin/dist

# Run strictly as non-root user
RUN chown -R node:node /app
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/server.js"]
