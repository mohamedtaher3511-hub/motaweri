# MOTAWERI Self-Hosted Orchestration Server (Node 22 + Python3 artifact verifier)
FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json bun.lock* ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    MOTAWERI_DATA_DIR=/data

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl python3 tar gzip && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /data && chown -R 1000:1000 /data

COPY package.json bun.lock* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY server.ts ./
COPY src/server ./src/server
COPY src/types.ts ./src/types.ts

RUN chown -R 1000:1000 /app

USER 1000:1000
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["npm", "start"]
