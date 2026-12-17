# 人脸服务（独立进程）：只认 subject_id，模板加密存本地 SQLite。
# 生产镜像只运行 esbuild 编译后的 JS，不携带 TypeScript 源码和 source map。
# 构建上下文是仓库根：face-service 依赖 shared/face-protocol.ts。
FROM node:24.22.3-bookworm-slim AS build

ENV npm_config_nodedir=/usr/local \
    npm_config_build_from_source=true

RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY face-service/package.json face-service/package-lock.json ./face-service/
# 构建阶段不需要 better-sqlite3 原生模块，只需要 esbuild 打包。
RUN cd face-service && npm ci --ignore-scripts --no-audit --no-fund

COPY face-service/src ./face-service/src
COPY shared ./shared

RUN cd face-service && npm run build \
    && npm prune --omit=dev --no-audit --no-fund \
    && npm rebuild better-sqlite3 --no-audit --no-fund \
    && find dist -type f -name '*.map' -delete

FROM node:24.22.3-bookworm-slim

ENV NODE_ENV=production \
    FACE_HOST=0.0.0.0 \
    FACE_PORT=3100 \
    FACE_DB_PATH=/data/face.db

WORKDIR /app

COPY --from=build /app/face-service/package.json ./face-service/package.json
COPY --from=build /app/face-service/node_modules ./face-service/node_modules
COPY --from=build /app/face-service/dist ./face-service/dist
COPY face-service/loader.cjs ./face-service/loader.cjs

RUN mkdir -p /data && chown -R node:node /data

USER node
WORKDIR /app/face-service
EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.FACE_PORT||3100)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "loader.cjs"]
