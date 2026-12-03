# Sockpit — single image: the collector, which also serves the page.
#
#   docker build -t sockpit/sockpit .
#   docker run --rm -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit
#
# Then, on the game side: SOCKPIT_URL=http://127.0.0.1:4700/ingest, and the page on http://localhost:4700.
# Without SOCKPIT_PASSWORD, the page and its API only answer on localhost: publish the port on
# 127.0.0.1 as above. To open the page from elsewhere (server, HTTPS behind a reverse
# proxy): -e SOCKPIT_PASSWORD=… (and -e SOCKPIT_TRUST_PROXY=1 behind the proxy).
# The game in another container: same Docker network, SOCKPIT_URL=http://sockpit:4700/ingest,
# and SOCKPIT_TOKEN on both sides. MCP server for AIs: -e SOCKPIT_MCP_TOKEN=… (off without it).

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/agent/package.json packages/agent/
COPY packages/collector/package.json packages/collector/
COPY packages/web/package.json packages/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages packages
RUN npm run build -w @sockpit/protocol -w @sockpit/collector -w @sockpit/web
# The collector's runtime dependencies only (npm prune keeps the workspaces' development
# dependencies).
RUN rm -rf node_modules && npm ci --omit=dev -w @sockpit/collector --no-audit --no-fund

FROM node:24-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4700 SOCKPIT_DATA=/data/sockpit.db
WORKDIR /app
# Recorded sessions (SQLite): keep them in a volume.
RUN mkdir /data && chown node:node /data
VOLUME /data
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/protocol/package.json packages/protocol/
COPY --from=build /app/packages/protocol/dist packages/protocol/dist
COPY --from=build /app/packages/collector/package.json packages/collector/
COPY --from=build /app/packages/collector/dist packages/collector/dist
COPY --from=build /app/packages/web/dist packages/web/dist
COPY LICENSE ./
LABEL org.opencontainers.image.title="Sockpit" \
      org.opencontainers.image.description="The flight recorder for your WebSocket and Socket.IO traffic" \
      org.opencontainers.image.source="https://github.com/Raito777/sockpit" \
      org.opencontainers.image.licenses="MIT"
USER node
EXPOSE 4700
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4700/api/auth').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "packages/collector/dist/main.js"]
