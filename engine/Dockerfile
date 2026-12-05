FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
ENV NODE_ENV=production \
    DATA_URL=http://data:8000 \
    OPENTICKER_INTERNAL_TOKEN_FILE=/data/internal.token
# Same uid as the data service, so it can read the token in the shared volume.
USER 10001:10001
HEALTHCHECK --interval=60s --timeout=5s --start-period=60s --retries=3 \
    CMD node -e "const t=+require('fs').readFileSync('/tmp/heartbeat','utf8');process.exit(Date.now()-t<300000?0:1)"
CMD ["node", "src/main.js"]
