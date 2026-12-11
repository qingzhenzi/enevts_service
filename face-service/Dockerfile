# 人脸服务（独立进程）：只认 subject_id，模板加密存本地 SQLite。
# Node 24 直接运行 TypeScript（type stripping），不需要编译步骤。
# 构建上下文是仓库根：face-service 依赖 shared/face-protocol.ts。
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    FACE_HOST=0.0.0.0 \
    FACE_PORT=3100 \
    FACE_DB_PATH=/data/face.db

WORKDIR /app

COPY face-service/package.json ./face-service/package.json
# better-sqlite3 自带 linux-x64 prebuild；不要加 --ignore-scripts，保持可复现。
RUN cd face-service && npm install --omit=dev --no-audit --no-fund

COPY face-service/src ./face-service/src
COPY shared ./shared

RUN mkdir -p /data && chown -R node:node /data

USER node
WORKDIR /app/face-service
EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.FACE_PORT||3100)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.ts"]
