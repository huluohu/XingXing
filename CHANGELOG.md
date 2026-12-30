# 更新日志

版本号全仓统一（根/client/server/core 的 package.json、src-tauri 的
Cargo.toml 与 tauri.conf.json、前端 `src/version.ts`），发版时一起改。

## 0.1.0 — 2026-12-30

首个可发布基线（M0–M2 + M3a）：

- 单机完整：页面树、BlockNote 块编辑、双链 `[[`/`@` 与反链、封面/属性标签、
  数据库表格视图（七型属性、筛选/排序/分组）、中文全文搜索（bigram+拼音，
  Cmd+K 命令面板）、多主题四套、导入导出（Markdown/HTML/ZIP/Notion 包对账）、
  版本历史、模板、回收站。
- 服务端完整：Fastify + PostgreSQL（默认内嵌 PGlite 零依赖，外部 PG 可选）、
  注册登录四角色、Hocuspocus/Yjs 实时同步与离线合并、绑定上行/解绑保留、
  页面级权限、公开分享链接、邀请、API Key 开放接口、管理员后台、
  Docker 单镜像 compose 自托管。
- 桌面端：Tauri 2 + rusqlite 本地 SQLite 真源（Linux 真编译验证，
  Win/Mac 靠 CI 构建）。
- 移动端与 PWA：底部导航、编辑键盘工具栏、安全区/手势适配；
  PWA manifest + Service Worker 离线应用壳，可安装到桌面/主屏幕。
