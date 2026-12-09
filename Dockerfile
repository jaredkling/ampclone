# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@12.9.0
WORKDIR /app
COPY .npmrc ./
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    qemu-system-x86 \
    qemu-utils \
    genisoimage \
    ca-certificates \
    curl \
    openssh-client \
    tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    BIND_HOST=0.0.0.0 \
    APP_PORT=3000 \
    MKISOFS_BIN=genisoimage

COPY --from=build /app /app
VOLUME ["/data"]
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/dist/index.js"]
