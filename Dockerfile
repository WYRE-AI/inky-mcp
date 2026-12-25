# Multi-stage build for efficient container size (gorelo-mcp / foundu-mcp conventions)
FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202 AS builder

ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

WORKDIR /app

COPY package*.json ./
RUN npm ci --ignore-scripts

COPY . .
RUN npm run build
RUN npm prune --omit=dev

FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202 AS production

RUN apk -U upgrade --no-cache

RUN addgroup -g 1001 -S inky && \
    adduser -S inky -u 1001 -G inky

WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules

RUN mkdir -p /app/logs && chown -R inky:inky /app

# Remove bundled npm/npx from the runtime image
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

USER inky

EXPOSE 8080

# Transport-aware: stdio mode has no HTTP listener, so the probe passes;
# http mode (image default ENV MCP_TRANSPORT=http) keeps the /health probe.
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD /bin/sh -c '[ "$(printf '%s' "${MCP_TRANSPORT:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" = "stdio" ] || wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1'

# 0.0.0.0 is safe here only because startup refuses to listen without a real
# CONDUIT_S2S_SECRET. AUTH_MODE=gateway never falls back to image env credentials.
ENV NODE_ENV=production
ENV LOG_LEVEL=info
ENV MCP_TRANSPORT=http
ENV MCP_HTTP_PORT=8080
ENV MCP_HTTP_HOST=0.0.0.0
ENV AUTH_MODE=gateway
ENV INKY_TOOL_TIERS=read,admin

CMD ["node", "dist/index.js"]

ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

LABEL io.modelcontextprotocol.server.name="io.github.WYRE-AI/inky-mcp"
LABEL maintainer="engineering@wyre.ai"
LABEL version="${VERSION}"
LABEL description="INKY Phish Fence MCP Server - read-only Model Context Protocol sidecar"
LABEL org.opencontainers.image.title="inky-mcp"
LABEL org.opencontainers.image.description="Read-only MCP sidecar for the INKY Phish Fence External API"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.created="${BUILD_DATE}"
LABEL org.opencontainers.image.revision="${COMMIT_SHA}"
LABEL org.opencontainers.image.source="https://github.com/WYRE-AI/inky-mcp"
LABEL org.opencontainers.image.documentation="https://github.com/WYRE-AI/inky-mcp/blob/main/README.md"
LABEL org.opencontainers.image.url="https://github.com/WYRE-AI/inky-mcp/pkgs/container/inky-mcp"
LABEL org.opencontainers.image.vendor="Wyre Technology"
LABEL org.opencontainers.image.licenses="Apache-2.0"
