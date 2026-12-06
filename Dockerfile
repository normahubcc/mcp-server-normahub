# NormaHub MCP Server — Streamable HTTP transport in a hardened container.

FROM node:22.12-alpine AS builder
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src/ ./src/
RUN npm run build

FROM node:22.12-alpine AS runner
WORKDIR /app

# hadolint ignore=DL3018
RUN apk add --no-cache tini

ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    NORMAHUB_MCP_PASSTHROUGH_AUTH=1

COPY --chown=node:node --chmod=644 package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --chown=node:node --from=builder /app/dist ./dist

LABEL io.modelcontextprotocol.server.name="io.github.normahubcc/mcp-server-normahub"

USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/sse.js"]
