FROM node:24-bookworm-slim AS test
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src/ ./src/
COPY public/ ./public/
COPY test/ ./test/
COPY tsconfig.json ./

USER 1000:1000
RUN npm run typecheck && npm test

USER root
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS runtime
USER root
WORKDIR /app

ENV NODE_ENV=production \
    PORT=7799 \
    CLOUD_FILES_DIR=/files \
    CLOUD_DATA_DIR=/data \
    CLOUD_SERVER_NAME=umbrel \
    CLOUD_PANEL_PEERS=auto \
    TZ=Europe/Madrid

RUN apt-get update \
    && apt-get install -y --no-install-recommends util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o 1000 -g 1000 /files /data
COPY --from=test /app/package.json ./
COPY --from=test /app/node_modules/ ./node_modules/
COPY --from=test /app/src/ ./src/
COPY --from=test /app/public/ ./public/
COPY --chmod=0755 entrypoint.sh /usr/local/bin/cloud-entrypoint

EXPOSE 7799 7443
ENTRYPOINT ["/usr/local/bin/cloud-entrypoint"]
CMD ["node", "src/index.ts"]
