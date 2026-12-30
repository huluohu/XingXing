# 狌狌单镜像：服务端 API + 内置 Web 客户端同一进程。
# 构建：docker build -t xingxing:latest .
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/client/package.json apps/client/package.json
COPY apps/server/package.json apps/server/package.json
COPY packages/core/package.json packages/core/package.json
RUN npm ci --ignore-scripts
COPY packages packages
COPY apps/client apps/client
COPY apps/server apps/server
RUN npm run build && npm run build:server && npm prune --omit=dev --ignore-scripts

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3210 HOST=0.0.0.0
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/server/package.json apps/server/package.json
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/server/migrations apps/server/migrations
COPY --from=build /app/apps/client/dist apps/client/dist
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 3210
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:3210/api/health || exit 1
CMD ["node", "apps/server/dist/index.js"]
