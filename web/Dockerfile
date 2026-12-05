FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Bundle only: the TypeScript type check (npm run build) is a development step and costs RAM.
# Node picks a small heap on low-memory servers; the bundler needs ~600 MB.
ENV NODE_OPTIONS=--max-old-space-size=1536
RUN npx vite build

FROM nginx:1.29-alpine
RUN apk add --no-cache openssl
ENV DATA_UPSTREAM=data:8000
COPY docker/default.conf.template /etc/nginx/templates/default.conf.template
COPY docker/15-basic-auth.sh /docker-entrypoint.d/15-basic-auth.sh
RUN chmod +x /docker-entrypoint.d/15-basic-auth.sh && mkdir -p /etc/nginx/auth.d
COPY --from=build /src/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1/healthz || exit 1
