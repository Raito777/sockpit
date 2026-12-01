# Sockpit — image unique : le collecteur, qui sert aussi la page.
#
#   docker build -t sockpit/sockpit .
#   docker run --rm -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit
#
# Puis, côté jeu : SOCKPIT_URL=http://127.0.0.1:4700/ingest, et la page sur http://localhost:4700.
# Sans SOCKPIT_PASSWORD, la page et son API ne répondent qu'à localhost : publier le port sur
# 127.0.0.1 comme ci-dessus. Pour ouvrir la page d'ailleurs (serveur, HTTPS derrière un proxy
# inverse) : -e SOCKPIT_PASSWORD=… (et -e SOCKPIT_TRUST_PROXY=1 derrière le proxy).
# Le jeu dans un autre conteneur : même réseau Docker, SOCKPIT_URL=http://sockpit:4700/ingest,
# et SOCKPIT_TOKEN des deux côtés. Serveur MCP pour les IA : -e SOCKPIT_MCP_TOKEN=… (coupé sans).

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
# Dépendances d'exécution du collecteur seulement (npm prune garde celles de développement
# des espaces de travail).
RUN rm -rf node_modules && npm ci --omit=dev -w @sockpit/collector --no-audit --no-fund

FROM node:24-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4700 SOCKPIT_DATA=/data/sockpit.db
WORKDIR /app
# Sessions enregistrées (SQLite) : à garder dans un volume.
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
      org.opencontainers.image.source="https://github.com/sockpit/sockpit" \
      org.opencontainers.image.licenses="MIT"
USER node
EXPOSE 4700
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4700/api/auth').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "packages/collector/dist/main.js"]
