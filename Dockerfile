# Sockpit — image unique : le collecteur, qui sert aussi la page.
#
#   docker build -t sockpit/sockpit .
#   docker run --rm -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit
#
# Puis, côté jeu : SOCKPIT_URL=http://127.0.0.1:4700/ingest, et la page sur http://localhost:4700.
# Publié en local seulement (127.0.0.1) tant que la page n'a pas d'authentification.
# Le jeu dans un autre conteneur : même réseau Docker, SOCKPIT_URL=http://sockpit:4700/ingest,
# et SOCKPIT_TOKEN des deux côtés.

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
USER node
EXPOSE 4700
CMD ["node", "--disable-warning=ExperimentalWarning", "packages/collector/dist/main.js"]
