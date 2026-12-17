# 控制面（Nuxt）生产镜像。
# 注意：Node 24 LTS（Nuxt 对 node 版本有要求）；better-sqlite3 依赖包内自带 linux-x64 prebuild。
FROM node:24.22.3-bookworm-slim AS build
WORKDIR /app

RUN npm install -g pnpm@10 --no-audit --no-fund

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build \
    && find /app/.output -type f -name '*.map' -delete

FROM node:24.22.3-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DB_MIGRATIONS_DIR=/app/migrations

WORKDIR /app

# .output 已包含运行期依赖（含 better-sqlite3 的 prebuild），不需要 node_modules。
COPY --from=build /app/.output ./.output
# 迁移目录不在 .output 里，必须单独带进镜像，否则启动时只会 warn 并跳过迁移。
COPY --from=build /app/server/db/migrations ./migrations

RUN mkdir -p /app/data /app/logs && chown -R node:node /app/data /app/logs

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", ".output/server/index.mjs"]
