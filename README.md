# 狌狌 Xingxing

类 Notion 的知识库 App。客户端独立完整，不依赖服务端，装上就能用；
服务端同样完整，多用户、多端同步、可自托管。先单机用，之后绑服务端开启同步，
同一个工作区不迁移、不重建。

名字出自《山海经·南山经》招摇之山：

> 有兽焉，其状如禺而白耳，伏行人走，其名曰狌狌，食之善走。

白耳猿，能言，后世谓其知往事。知识库记往事、通往来，正是狌狌。

## 平台

Windows / macOS / Linux / Android / iOS / Web，一套代码。

## 技术栈

- 客户端：Tauri 2 + React + TypeScript + Vite
- 块编辑器：BlockNote（Tiptap / ProseMirror）
- 本地存储：SQLite（FTS5 全文搜索）
- 同步：Yjs CRDT + Hocuspocus（WebSocket）
- 服务端：Node + TypeScript + Fastify + PostgreSQL
- 附件：S3 兼容存储（MinIO / R2）
- 部署：Docker 单镜像，compose 一条命令自托管

## 一期范围

页面树、块编辑、全文搜索、多端同步、分享链接。

二期：数据库多视图（表格/看板/日历）、实时协作光标、AI 问答（pgvector）。

## 目录

- `apps/client` — Tauri 客户端（桌面 + 移动 + Web）
- `apps/server` — 同步与 API 服务端
- `packages/core` — 共享数据模型与同步协议
- `docs/` — 架构与设计文档

## 开发（M0 骨架）

```bash
npm install        # workspaces：apps/client + packages/core
npm run dev        # Web 预览 http://127.0.0.1:1420（IndexedDB 存储）
npm run build      # tsc + vite build
npm run preview    # 预览构建产物 http://127.0.0.1:4173
node apps/client/scripts/verify-m0.mjs   # Playwright 验收（需先 build）
```

桌面/移动端走 Tauri 2（apps/client/src-tauri），本地真源 SQLite
（rusqlite 自写 command，镜像 packages/core 的 Storage 接口）；
Web 版用 IndexedDB 实现同一接口。依赖版本全部精确锁定，
BlockNote 0.59.0（0.x，升级走回归；禁止引入 @blocknote/xl-* GPL 包）。
