# SPDX-FileCopyrightText: 2026 mindreset
# SPDX-License-Identifier: Apache-2.0
#
# 中文：两阶段镜像：build 阶段装 devDeps 并把 TS 编成 dist，runtime 阶段只留 dist、web 与运行时依赖；
#   进程以 node（uid 1000）运行，`/app/data` 由宿主目录挂进来。
#
# English: A two-stage image: the build stage installs devDeps and compiles the TS into dist, the
#   runtime stage keeps only dist, web and the runtime dependencies; the process runs as node
#   (uid 1000) and `/app/data` is expected to be a host mount.
#
# 冻结：不 COPY 宿主的 node_modules（@napi-rs/canvas 必须在本镜像内装成 linux-x64）；不 COPY test
#   到 runtime 阶段；不以 root 运行。
# Frozen: never COPY a host node_modules (@napi-rs/canvas must be installed for linux-x64 inside this
#   image), never COPY test into the runtime stage, and never run as root.

# ---- 第一阶段：装 devDeps 并编译 / Stage 1: devDeps and build ----
FROM node:22-bookworm-slim AS build
# 时钟布局 helper 需要 C 编译器；运行阶段只留编好的二进制。
# The clock layout helper needs a C compiler; the runtime stage keeps only the built binary.
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY native ./native
COPY src ./src
# test/ 必须一起进编译：tsconfig 的 include 是 ["src","test"]，缺了它 tsc 把 rootDir 推断成 src，
# 产物变成 dist/main.js，与 start 脚本要的 dist/src/server/main.js 对不上。
# test/ must be present: tsconfig includes ["src","test"], and without it tsc infers rootDir=src so the
# output lands in dist/main.js instead of the dist/src/server/main.js the start script expects.
COPY test ./test
RUN npm run build && npm run build:helper

# ---- 第二阶段：只留运行时 / Stage 2: runtime only ----
FROM node:22-bookworm-slim AS runtime
# 中文字体与 mDNS：没有 CJK 字体渲染直接抛 PaintError("font")；libnss-mdns 让容器内能解析 .local。
# CJK font and mDNS: without a CJK family the render throws PaintError("font"); libnss-mdns lets the
# container resolve .local names.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fonts-noto-cjk libnss-mdns \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# 中文：runtime 的 /app/dist 已含 dist/native/clock-layout-helper，代码默认路径直接命中，不另做拷贝。
# English: runtime's /app/dist already contains dist/native/clock-layout-helper, which the default
#   lookup hits; no separate copy is made.
COPY --from=build /app/dist ./dist
COPY web ./web
ENV NODE_ENV=production READPICO_CONFIG=/app/data/config.json READPICO_PORT=8080
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.READPICO_PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/src/server/main.js"]
