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
- 附件：本地文件系统（内容寻址 SHA-256）；S3 兼容存储预留未启用
- 部署：Docker 单镜像，compose 一条命令自托管

## 功能范围（v0.1.0）

单机：页面树、块编辑、双链/反链、中文全文搜索、数据库四视图
（表格/看板/日历/画廊）+ 关联/汇总、评论、版本历史、模板、导入导出。
联机：多用户/四角色、页面级权限、Yjs 实时同步、公开分享、邀请、
API Key、剪藏、Webhook/自动化。AI：BYOK 写作辅助、知识库问答（RAG）、
MCP Server 双端 + MCP Client。详见 CHANGELOG。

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

## 服务端与实时同步（M2a/M2b）

```bash
npm run build && npm run build:server
npm run start:server   # http://127.0.0.1:3210，API + Web 客户端同进程
node apps/server/scripts/verify-m2a.mjs        # API 集成测试
node apps/client/scripts/verify-m2a-web.mjs    # 联机 Web 实测（需先 build 两端）
node apps/client/scripts/verify-m2b.mjs        # 双端实时/离线合并/绑定解绑实测
```

- **不需要单独装 PostgreSQL**：默认内嵌 PGlite（嵌入式真 Postgres，
  数据在 `./data/pglite`，`PGLITE_DATA_DIR` 可改），零外部依赖；
  设了 `DATABASE_URL` 才走外部 PostgreSQL，同一套 SQL 迁移。
  启动日志会明示当前模式（embedded / external）。
- `ALLOW_REGISTRATION=false` 关闭开放注册（首个用户始终可注册且为实例管理员）。

### 部署（自托管）

默认一条命令，单容器跑完（数据库内嵌、附件落 `./data/attachments`，
备份拷走整个 `data/` 目录即可）：

```bash
docker compose up -d --build
# 浏览器打开 http://<服务器>:3210 即 Web 客户端，侧栏「连接 / 绑定服务端」登录
```

外部 PostgreSQL 是可选升级路径，仅在多实例共用一个库、大并发写入、
或已有 PG 运维体系时才需要：取消 `docker-compose.yml` 里
`DATABASE_URL` 一行的注释并改密码（与 `postgres` 服务的
`POSTGRES_PASSWORD` 保持一致），然后
`docker compose --profile scale up -d --build`。

数据迁移限制（如实）：内嵌库与外部库之间没有自动迁移工具。切换前
先停服备份 `data/`；逻辑迁移走应用层——在旧实例里全工作区导出
ZIP，在新实例注册后导入（页面/数据库可迁，账号、成员关系、分享
链接、API Key 不随导出迁移，需在新实例重建）。直接把 PGlite 数据
目录当 PG 数据目录挂载不可行，两者文件格式不互通。
- 实时同步：Hocuspocus WebSocket（`/collab`，Yjs 13.6 CRDT，节流落盘
  `page_docs.yjs_state`）+ 元数据事件广播（`/events`）。文档冲突 CRDT
  合并；元数据 last-write-wins（服务端 `updated_at` 为准）。
- 绑定：本地工作区登录后选「绑定本地」，全部页面/数据库/版本/模板
  上行合并（同 id 同内容跳过、内容不同生成冲突副本并报告），本地成为
  同步副本（IndexedDB 镜像，离线可编辑、重连合并）。解绑后本地完整
  保留照常单机使用，服务端数据不删。单机模式始终不依赖服务端。
- 附件：联机图片/封面走服务端附件接口（内容寻址 SHA-256，本地文件
  系统 `ATTACHMENT_DIR`，签名 URL 下载；S3 兼容存储预留未启用），
  单机模式保持本地存储。

## 下载与安装

发布包在 GitHub Releases（打 `v*` tag 由 CI 自动构建三平台桌面包、
Android APK、Web 压缩包并推 Docker 镜像到 GHCR）。

| 平台 | 包 | 装法 |
|---|---|---|
| Windows | NSIS `.exe`（推荐）/ `.msi` | 双击安装。未代码签名，SmartScreen 提示「未知发布者」时点「更多信息 → 仍要运行」 |
| macOS | universal `.dmg`（Intel + Apple Silicon） | 拖入「应用程序」。未 Apple 公证，首次打开被拦时到「系统设置 → 隐私与安全性」点「仍要打开」 |
| Linux | `.AppImage` / `.deb` | AppImage：`chmod +x` 后直接运行；deb：`sudo dpkg -i` |
| Android | `.apk`（arm64 / x86_64） | 直接安装（允许「安装未知应用」）。当前为 debug 签名，不能上架商店；换正式签名时需先卸载，卸载前先导出工作区 |
| iOS | 暂无安装包 | 用 PWA：Safari 打开 Web 版 → 分享 → 添加到主屏幕 |
| Web / 自托管 | Docker 镜像 `ghcr.io/huluohu/xingxing` 或 `xingxing-web-*.tar.gz` | 见上方「部署（自托管）」，`docker compose up -d` 一条即跑 |

签名状态如实：桌面包暂未做 Windows 代码签名与 macOS 公证，
Android 为 debug 签名。证书/密钥到位后同一流水线产出正式签名包，
应用内自动更新（Tauri updater）配置预留见 `docs/updater.md`，未启用。

## 导出格式（离开狌狌也能打开）

侧栏「导出工作区」生成 `<工作区名>-导出.zip`，里面是开放格式，
不依赖狌狌即可完整阅读（退出测试口径）：

- **每页一个 Markdown 文件**（`.md`，UTF-8）：H1 为页标题，正文含
  标题/列表/待办/引用/代码/表格/图片/链接；双链写成 `[[目标页标题]]`。
  目录结构镜像页面树：有子页的页进同名文件夹，子页在其内。
- **数据库另导出 CSV**（同名 `.csv`，带 BOM，Excel 可直接开）：
  首列行名称，其余为各属性列的文本值（单选/多选写选项名、关联写
  目标行标题）；每行同时有一份行页 Markdown 在数据库文件夹内。
- **本地图片抽成附件文件**：正文里内嵌（data:）的图片提取到
  `assets/image-N.<ext>`，Markdown 里改写为相对路径引用，解压后
  用任意 Markdown 阅读器（Typora/Obsidian/VS Code 等）打开即可看图。
- 单页也可单独导出 Markdown 或独立 HTML（内联样式，离线可看）。

如实说明导出不包含什么：回收站中的页面、评论、版本历史、页面权限/
分享链接、账号与成员关系、API Key 不随导出迁移；汇总属性是实时计算
值，CSV 中该列为空；外链图片与服务端附件 URL 保持原链接（不打包进
ZIP），离开服务端后可能失效；封面与页面属性标签不写入 Markdown。
ZIP 为零依赖 store 格式（不压缩），体积比压缩包大，任意解压工具可开。
