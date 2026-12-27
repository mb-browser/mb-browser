# syntax=docker/dockerfile:1
# ADR-025 自建镜像：Node 服务端（SQLite / PostgreSQL）+ 同源托管的 Admin（/admin/）。
# 构建：docker build -t mb-browser-server .   （多架构：docker buildx build --platform linux/amd64,linux/arm64 ...）
# 运行与配置见 deploy/compose.yaml 和 docs/deployment.md。

FROM node:24-bookworm-slim AS build
ENV PNPM_HOME=/pnpm CI=1
RUN corepack enable
WORKDIR /src
COPY . .
# 只装服务端与 Admin 及其工作区依赖（不装 Desktop / Electron）
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@mb-browser/server..." --filter "@mb-browser/admin..."
RUN pnpm build:selfhost

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    MB_DATA_DIR=/data \
    MB_HOST=0.0.0.0 \
    MB_PORT=8787
WORKDIR /app
# 单文件服务端已打包全部 JS 依赖，运行阶段不需要 node_modules
COPY --from=build /src/apps/server/dist ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.MB_PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "main.js"]
