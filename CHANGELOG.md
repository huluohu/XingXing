# 更新日志

版本号全仓统一（根/client/server/core 的 package.json、src-tauri 的
Cargo.toml 与 tauri.conf.json、前端 `src/version.ts`），发版时一起改。

## 0.1.1 — 2026-12-31

新功能与体验：

- 公式/图表块：块公式与行内公式（KaTeX 懒加载、源码编辑+实时预览、
  错误提示不崩）、Mermaid 图表块（懒加载、主题跟随）、代码块语言选择/
  语法高亮/行号/复制；Markdown 导入导出保留公式与 Mermaid 源码。
- 日记与每日笔记：日历入口、今日一键建页并按年月归档、心情/习惯打卡、
  年历热力图、最近日记增量渲染，快速记录可追加到今日日记。
- PDF 阅读批注：拖拽/选择导入、虚拟滚动阅读、大纲/页码/全文搜索、
  四色高亮与批注笔记、批注转笔记页并双链回原文、批注导出 Markdown；
  原文件内容寻址去重，批注增量存储。
- AI 连接修复：Docker 版 Web 客户端经自托管服务端代理转发 AI 请求，
  避开供应商浏览器跨域限制；桌面/移动端 Tauri 直连。新增智谱 Coding
  预设，连接错误按跨域、Key、地址/模型、超时等分类提示。Key 只随请求
  经手，不在服务端落库或记日志。
- README 面向用户系统性重写：定位、能力表、界面一览、下载安装、
  自托管部署、数据与退出、常见问题。

性能专项（万页级工作区，量测与复测数字见 docs/performance.md）：

- 服务端：搜索 postings 打包索引（迁移 010，旧库启动自动重建）、
  权限映射缓存、页面列表分页、批量导入、拼音修正；中文搜索
  p50 从 6.11s 降到 25.9ms（PGlite 15002 页量测）。
- 客户端：页面树/数据库表格虚拟滚动、搜索索引分片流水线构建
  （首片完成即可搜、进度条上报）、postings 打包与候选集搜索、
  编辑器等重分包启动懒加载；索引构建不再阻塞首次搜索。

安全加固批（细则见 docs/security-review.md）：

- 快照页沙箱 iframe、剪藏确认、批注守卫、导入作者与附件引用门、
  邀请名额原子占用、改密失效旧会话 + refresh token 重用检测
  （迁移 011 会话族）、附件引用校验等 20 余项；新增
  verify-security（67 项）与 verify-p1-security 并入 CI。
- 容器加固：只读根文件系统、tmpfs、cap_drop ALL、no-new-privileges。

Review 小修批：

- 被移除成员不再保留私有/受限页权限（删成员清显式授权、私有页
  转受限保留数据）；附件 XSS、链接协议校验、导入保留
  visibility 与受限授权、保存失败态提示等一批修复。

文档承诺销账批：

- 单页导出 PDF（客户端打印路线：打印样式、公式 MathML 预渲染、
  图片/表格，系统打印另存为 PDF，零新增体积）。
- 语雀导出包（Markdown+附件目录）与思源导出（.sy 包 / Markdown 包）
  基础导入：页面树、附件嵌入、HTML 残留清洗，报告对账来源与附件数。
- MCP 补齐 `append_blocks` / `update_block` / `create_database_row`
  （远程与本地 stdio 一致，共十工具）；远程 MCP 审计日志
  （调用者/Key/工具/结果/时间，管理员后台可见）。
- OpenAPI 文档 `GET /api/openapi.json` 随服务端发布，设置页有链接。
- AI 选中菜单加改语气（五种语气可选）/生成标题/生成摘要；
  LM Studio 预设快填；写作/问答/嵌入每功能可单独选模型（默认跟随主模型）。
- Webhook 新增分享访问事件 `share.viewed`。
- 文档口径销账：通行密钥/OIDC、S3 附件、桌面自动更新、块级引用/嵌入、
  Skill 宿主执行、官方技能库、定时自动化、浏览器扩展、管理员配额、
  pgvector、jieba、整理辅助、Agent 任务、RAG 范围可选等未实现项，
  在 README 与 docs/product.md、ai-integration.md、architecture.md
  逐处标注「规划中」与现状，不再冒充已实现。

样式与错误人话（P2 批）：

- 页面标题多行换行显示（自适应高度，不单行截断）；数据库满幅，
  表格/看板/日历/画廊四视图默认可见可切换（存量库首次打开自动补齐，
  之后删视图不再复活）；白板工具栏图标加文字标签与说明 tooltip、
  选中态 aria-pressed；侧栏底部 11 入口收纳为常用直达 +「更多」菜单。
- 行内公式改自有编辑弹窗（LaTeX 源码 + 实时预览），全仓
  window.prompt/alert 清零；移动端「关于」进真页面（版本/运行模式/
  存储用量/页面与回收站计数/回收站保留设置），不再 toast 占位。
- Service Worker 缓存名随版本号（构建注入，xx-shell-v<version>）。
- 英文原始错误不再直出 UI：全局人话映射（网络/权限/不存在/冲突/
  校验/服务端，错误码小字保留）；静默吞错逐处审计，用户可见失败补
  toast、内部降级补日志（见 docs/error-handling.md）。

服务端安全加固（P1 剩余批）：

- Webhook SSRF 防护：目标 URL 创建/修改/派发前过剪藏同套校验
  （内网/回环/云元数据/DNS 解析到内网拒绝，不跟随重定向）；
  自托管内网自动化显式 `ALLOW_PRIVATE_WEBHOOKS=1` 才放行。
- 回收站 30 天自动清理真实现：服务端启动+每 6 小时清理超期页及
  关联数据，单机客户端打开时清理；保留天数可调、0 关闭
  （服务端管理员后台 / `TRASH_RETENTION_DAYS`，单机在设置「关于」）。
- 注册安全默认：`ALLOW_REGISTRATION` 未显式设置时首个用户注册后
  自动关闭开放注册，显式 `=1` 才持续开放；管理员后台开关优先。
  compose 不再默认 `ALLOW_REGISTRATION=true`。
- 服务端响应加 CSP（应用壳同源脚本，分享 SSR 页单独严格策略）。
- 越权信息小漏修复：clientId 撞已有页无权一律 404 不漏标题、
  快照附件跨工作区不可挂载/读出、`/api/auth/me` 不再回 sessionId。
- AI 代理上游快速超时：首包（流式 15s/非流式 120s）与流式空闲
  （60s）超时快速失败，`XX_AI_PROXY_FIRST_BYTE_MS` /
  `XX_AI_PROXY_IDLE_MS` 可调。

- 性能专项（万页语料量测与优化，详见 docs/performance.md）：服务端
  搜索索引打包 postings（全库 1.76GB→88MB、中文搜索 p50 6.11s→26ms）、
  权限缓存、接口分页、批量导入（121→6.6ms/页）；客户端页面树/表格/
  看板虚拟滚动（树展开 DOM 42.9 万→2.2 千、滚动 2→58fps、5000 行
  表格打开 17s→1s）、索引分片构建不阻塞首屏与首次搜索、启动懒加载
  （主包 -29%）；存储管理：设置页存储面板（分类占用/一键清理/自动
  清理开关/索引重建，联机与单机双模式）、孤儿附件回收、剪藏快照
  保留天数（默认关；回收站保留沿用既有 30 天机制、面板展示）、
  CI 性能防回归（verify-perf）。
- 白板画布（P3c）：无限画布页面（文本卡/页面卡/形状/连线锚点跟随/
  自由手绘/图片拖入、小地图、框选多选、复制粘贴、撤销重做、网格吸附、
  对齐分布、导出 PNG/Markdown）；元素一行一条增量存储（单机 IndexedDB/
  桌面 SQLite/服务端表），联机 Yjs 元素级合并+光标可见；SVG 渲染+
  视口剔除，1000 元素只渲染可见集。

发版流水线修复版：

- Android：arm64-v8a / x86_64 分架构 release 包，正式签名
  （keystore 经仓库 Secrets 注入，缺失时流水线明确失败、不出 debug 包）；
  Rust release 产物 strip 符号，包体较 v0.1.0 的 253MB universal
  debug 包大幅缩小。从 v0.1.0 debug 签名版升级需先卸载（先导出工作区）。
- macOS：universal 之外新增 arm64（Apple Silicon）、x86_64（Intel）dmg。
- 资产命名统一 ASCII 带架构；v0.1.0 Release 正文下载表文件名校正
  （fix-release-notes 工作流，手动触发）。
- GHCR 镜像匿名拉取已验证公开可拉（v0.1.0 / latest）。
- 已知限制不变：Windows 未做代码签名（SmartScreen 提示）、macOS 未公证、
  iOS 用 PWA、S3 附件后端预留未启用、真机与真实供应商未实测。

## 0.1.0 — 2026-12-30

首个正式版本（M0–M3 + AI/MCP + 二期 P2a–P2c）：

- 单机完整：页面树、BlockNote 块编辑、双链 `[[`/`@` 与反链、封面/属性标签、
  数据库表格视图（九型属性：文本/数字/单选/多选/日期/勾选/链接/关联/汇总，筛选/排序/分组）、中文全文搜索（bigram+拼音，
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
- AI 与集成：AI 写作辅助（BYOK，OpenAI 兼容接口 / Ollama 本地，Key 只存
  本机；选中菜单润色/扩写/缩写/翻译/续写/总结、斜杠 AI 写作、流式预览）、
  知识库问答 RAG（BYOK 嵌入、引用来源跳转、无依据明说、未配嵌入降级
  关键词检索并明示）、MCP Server 双端（服务端远程 `/mcp` API Key 鉴权 +
  桌面本地 `xingxing mcp` stdio 直连 SQLite）、MCP Client（外部工具桥接、
  调用前确认）、官方 Skill 包、Webhook（HMAC 签名/重试/投递日志）与
  数据库自动化规则。
- 二期功能：数据库四视图（表格/看板/日历/画廊，多视图独立保存）、
  关联/汇总属性、页面与块级评论（@成员、解决/重开、公开页匿名评论）、
  网页/公众号剪藏（正文提取、图片转附件、原文快照防失效）、快速记录收件箱。
- 已知限制：桌面安装包未做 Windows 代码签名与 macOS 公证；Android 为
  debug 签名（可安装、不能上架）；iOS 无安装包，用 PWA 添加到主屏幕；
  S3 附件后端预留未启用（附件走本地文件系统）；真实 AI 供应商/Ollama、
  真实 MCP 客户端、真机移动端尚未实测（协议层 mock/harness 已验）。
