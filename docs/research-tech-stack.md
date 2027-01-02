# 迷谷技术栈调研报告

> 调研日期：2026-12-30。范围：BlockNote、Yjs + Hocuspocus、Tauri 2、SQLite FTS5 中文分词、Anytype/AFFiNE/AppFlowy 参考实现。口径：【已证实】= 官方文档/GitHub/实测；【推测】= 工程推导，需在迷谷上实测验证。

## 总判定

**栈成立，不需要换任何一层。** 五个环节都有生产级证据：BlockNote 有政府级部署（LaSuite Docs、OpenProject）、Yjs 是 JS CRDT 事实标准且 Hocuspocus 活跃维护、Tauri 2 桌面生产级/移动 stable、SQLite FTS5 + 预分词是中文搜索的成熟解法、AFFiNE 证明了「同一工作区原地开启同步」形态可行且与迷谷同构（本地 SQLite 存 Yjs + Postgres 关系元数据）。

代价同样清楚：这条栈把工作量从「造轮子」转移到「组装与边角」——全库离线同步层、元数据离线对账、移动端 IME/键盘、中文分词索引都要自己做，且没有一家参考产品用 Tauri，移动端 WebView 这条路无先例可抄。预算时按「组装工程」而非「套框架」估。

需要修正的两个原定细节：

1. **本地 SQLite 不用 tauri-plugin-sql，用 rusqlite 自写 Tauri command**（插件连接池无事务原语，多表原子写会翻车）。
2. **中文搜索不用 FTS5 内置 tokenizer，也不用第三方扩展，走应用层预分词**（jieba 搜索模式 + 汉字 bigram/unigram → unicode61 表；服务端 Postgres 同规则预分词，零扩展）。

---

## 1. BlockNote

**现状【已证实】**：最新 v0.59.0（2026-12-22），约每月一个 minor，仍是 0.x 且 minor 带 breaking change。GitHub 约 10.4k stars，官网称 100k+ 周安装。生产用户：法/德/荷三国共建的 LaSuite Docs（BlockNote+Yjs，数千公务员、官方称生产服务百万级用户）、OpenProject 17.0 Documents 模块（BlockNote+Hocuspocus）。核心团队约三人，靠政府级客户与 MPL 可 fork 兜底。

**自定义块【已证实】**：`createReactBlockSpec` 能力完整——content 三种（inline/plain/none）、嵌套 children 天然支持、layout block、slash 菜单项、toExternalHTML/parse 往返。硬限制：**props 只支持 boolean/number/string**，复杂结构序列化成 string 或放块外——迷谷的块内只存 id/枚举/标量，实体数据走自己的 SQLite/Yjs 模型，正好契合。

**数据库视图【已证实】**：核心没有 Notion 式数据库，内置 table 只是文档内表格。官方新包 `@blocknote/block-view`（Collection/Document/Property/View 四层、多视图模型、local-first）但 v0.1.4、pre-1.0、GPL-3.0-only，真正落地的只有 Table view，看板/画廊是愿景、日历无实现。**二期数据库按自研估工时**，只借它的模型设计；要用它须先向官方确认闭源授权。

**中文 IME【已证实+推测】**：界面内置 zh/zh-tw。正文拼音输入无高优开放问题（ProseMirror composition 处理是同类较好一档）；已知问题在菜单/工具栏的 Enter 处理（#1065 链接工具栏 CJK 双写，0.46.2 已修；0.59 修 suggestion 菜单触发符保持 composition）。自研 slash/@提及/自定义块输入框必须做 composition 防护，否则重演 #1065。

**移动端【已证实】**：无官方 React Native 方案，WebView 路线自扛：iOS 选区原生菜单与工具栏重叠（#2122）、iOS Safari 代码块语言选择器点不开（#3523）等边角未清。

**性能【已证实】**：无官方虚拟化/大文档基准；4,800 段落有实锤 issue #3596（自带 `:has()` CSS 规则致每次 Enter 全文档重排）。对策：单页块数软上限+子页面拆分、自定义块 memo 化、宿主 CSS 不用 `:has()`、一期用 3,000–5,000 块样本验收。不要假设万块长文流畅。

**Yjs 集成【已证实】**：官方一等支持且在免费核心内：`withCollaboration` 传 provider + `doc.getXmlFragment("document-store")`，远程光标/选区/用户名标签开箱即用；provider 自选，官方推荐清单含 Hocuspocus；离线靠 y-indexeddb（Tauri 场景用 SQLite 存 Yjs update 替代，需自研适配【推测可行】）。评论 `CommentsExtension` + `YjsThreadStore` 免费、随协作同步、离线可评论。服务端 `@blocknote/server-util` 可 YDoc↔Block JSON 转换（索引/导出/分享页）。

**许可证【已证实】**：核心 MPL-2.0，全部块/UI/实时协作/评论免费，可闭源商用。XL 包（AI 集成、多列布局、PDF/DOCX/ODT/Email/Typst 导出）双授权：GPL-3.0 免费或闭源买 Business **$195/月年付（$2,340/年）**。一期零授权成本；误装 `@blocknote/xl-*` 进闭源发行版是已知雷区，依赖审查要卡住。

**导出【已证实】**：Block JSON / BlockNote HTML 无损；标准 HTML 与 Markdown 均**有损**（非列表子块拍平、颜色丢失、自定义块无转换方法则丢），Markdown 只是 CommonMark+GFM 子集。存储与同步以 Block JSON/Yjs 为准，Markdown 定位导出/互通，不承诺双向无损（与 Obsidian 式文件真相源冲突，产品定义上提前取舍）。

来源：[BlockNote 官网](https://www.blocknotejs.org/)、[定价](https://www.blocknotejs.org/pricing)、[自定义块文档](https://www.blocknotejs.org/docs/features/custom-schemas/custom-blocks)、[协作文档](https://www.blocknotejs.org/docs/features/collaboration)、[格式文档](https://www.blocknotejs.org/docs/foundations/supported-formats)、[LaSuite 案例](https://interoperable-europe.ec.europa.eu/collection/open-source-observatory-osor/document/frances-open-source-lab-when-government-meets-open-source-lasuite-docs-story)、[OpenProject](https://www.openproject.org/blog/real-time-collaboration-in-documents/)、[issue #3596](https://github.com/TypeCellOS/BlockNote/issues/3596)、[block-view](https://npmx.dev/package/@blocknote/block-view)

## 2. Yjs + Hocuspocus

**现状【已证实】**：Yjs 稳定线 13.6.x（v13.6.33，2026-09），v14 以 `@y/y` 走 RC、API 大改未正式发布——**pin 13.6 线**，注意部分周边包 latest 已指向 v14 预览轨。官方生产名单含 AFFiNE、GitBook、Evernote、JupyterLab、Linear 等（Notion 用 Yjs 无官方证据，勿引用）。Hocuspocus v4（2026 年初，脱离 Node 绑定、可跑 Bun/Deno/Workers）近月度发版，维护方 Tiptap 自家付费 Collab 云跑在它上面，是持续维护的最强信号。**无继任者**：y-sweet 已停滞（作者停更、母公司被收购），Liveblocks/PartyKit 是不同部署模型（托管 SaaS / 绑 Cloudflare），与自托管定位冲突。

**持久化【已证实】**：官方只有 Database（通用回调）/SQLite/S3 三个扩展，**没有官方 Postgres 扩展，社区包已死勿用**。迷谷用 Database 扩展自接 Postgres bytea 整快照（几十行）：`onStoreDocument` 防抖（默认 2s/max 10s）整文档覆盖写，一页一 doc、单页通常 < 数百 KB 足够。表结构预留 `version/state_vector/updated_at`，多实例用 CAS 防覆盖竞态（整快照模式最易踩的坑：两实例各持内存 doc，后写覆盖先写）；Redis 扩展只做跨实例同步不分摊 CPU，单机先行、真多实例再加。store 内部自己 catch+告警+重试，不要把异常抛给框架（有生产项目因 store reject 后文档永不落盘），并写注入失败回归测试。

**鉴权【已证实】**：`onAuthenticate` 按文档授权够用：Fastify 查权限表签短期 JWT（绑 documentName+readOnly+过期），Hocuspocus 只验签。只读设 `connectionConfig.readOnly = true`（服务端丢弃更新，真安全边界）；坑：部分官方文档写 `data.connection.readOnly`，写错静默失效、只读变可写，必须写真实连接集成测试。撤销不即时（只在连接时验），补三件套：`onTokenSync` 中途验 token、`beforeHandleMessage` 复查、服务端 `closeConnections` 踢人。粒度只有文档级（Yjs 更新是二进制增量，服务端不解析内容做不了块级权限）——迷谷权限到页为止正好匹配，页内块级只读此架构不支持。

**规模与内存【已证实】**：单 doc 只增不减是 CRDT 本性，gc 只能压内容不能删墓碑；普通笔记页多年数百 KB 可接受，高频覆写型数据（计数器、把数据库每行塞进一个 doc）不要进 Yjs。服务端懒加载 + 无连接卸载（`unloadImmediately` 默认 true），无内置 LRU/上限，要自加监控与连接/单 doc 大小上限；暖缓存（unloadImmediately=false）有删除复活竞态。

**离线合并【已证实】**：单 doc 离线合并是 Yjs 强项（state vector 差集、乱序重复都收敛）。真坑在**全库离线同步**：HocuspocusProvider 一 doc 一连接，几千页不能每页开 WebSocket，subdocuments 官方 provider 也不支持批量同步。共识解法双层：实时层只连当前打开页 + 后台 pull 层（元数据增量拉取 + REST 拉 doc 状态 applyUpdate）。这层要自己设计，是同步部分最大的自研量。另：离线期间权限被收回/页面被删，本地副本不能静默丢弃也不能复活，靠元数据墓碑拦 + 提示用户另存。

**版本历史【已证实】**：原生 Snapshot API 与 GC 互斥（要 gc:false、全历史永久保留、回滚无公开 API），成熟产品（Tiptap Collab、Liveblocks、BlockNote 0.56、AFFiNE）全是服务端周期整快照。迷谷照此：gc 开 + `onStoreDocument` 旁路按稀疏策略（距上版 >N 分钟且有变化）存 `page_versions`，恢复生成新版并先自动存当前版。UndoManager 只管编辑期撤销，不是版本历史。

**元数据划分【已证实方向】**：页面树/权限走关系表、内容走 CRDT，与 AFFiNE 实际架构一致；没有知名产品把权限放进 CRDT（权限是服务端权威数据，与无权威合并冲突）。四个一致性坑提前设计：① 建页双写非原子（关系表先行、doc 懒初始化、幂等键；标题定单一事实源）；② 离线建页/改树（客户端生成 UUID、本地先行、上行对账、父节点已删落收件箱）——这条划分最大的自研量；③ 删除墓碑拦 doc 复活（含 Hocuspocus 暖 doc 待执行 store）；④ 分享子树 = 关系表算有效权限 → 签 per-doc token，权限变更批量踢连接，分享链接是特殊 token。

来源：[yjs releases](https://github.com/yjs/yjs/releases)、[Hocuspocus releases](https://GitHub.Com/ueberdosis/hocuspocus/releases)、[Database 扩展](https://tiptap.dev/docs/hocuspocus/server/extensions/database)、[鉴权指南](https://tiptap.dev/docs/hocuspocus/guides/authentication)、[hooks 文档](https://tiptap.dev/docs/hocuspocus/server/hooks)、[Redis 扩展](https://tiptap.dev/docs/hocuspocus/server/extensions/redis)、[Subdocuments](https://beta.yjs.dev/docs/api/subdocuments/)、[千 doc 同步讨论](https://discuss.yjs.dev/t/how-to-sync-thousands-of-documents-and-have-local-persistent-store/377)、[Tiptap Snapshot](https://tiptap.dev/docs/collaboration/documents/snapshot)

## 3. Tauri 2

**现状【已证实】**：稳定版 2.13.1（2026-12-12），高频迭代；Tauri 3 仅 alpha 不上生产。桌面生产级（GitButler、Hoppscotch、Spacedrive 等；2026-06 实测 Mac 应用中 Tauri 占 7.7%）；移动端官方 stable 但自认非「一等公民」完成态、API 逐项追赶桌面（如 iOS badge count 2.13 才补），**无同量级移动生产标杆**，这是成熟度最重要的一条负证据。iOS 开发须 macOS + 完整 Xcode + CocoaPods，移动 CI 仍标 experimental；最低 Android API 24 / iOS 15。

**WebView 四引擎【已证实】**：Windows WebView2（Chromium evergreen，版本随机器漂移）、macOS/iOS WKWebView（锁系统版本，老系统无修复）、Linux WebKitGTK（最弱，发行版碎片化、NVIDIA DMABUF 白屏有官方排查页）、Android 系统 WebView（老设备可长期停旧版）。连带结论：Service Worker 基本不可用（离线靠 Rust/SQLite）；IndexedDB 有被 ITP 清的风险（本地真源放 SQLite，前端存储只放可丢缓存）；CSS 兼容下限由最老 WKWebView/WebKitGTK 决定，须 feature-detect 降级，不能只在 Chrome 验。

**中文 IME（最高风险）【已证实】**：无证据表明 Tauri 本身有系统性 IME 缺陷，风险面是 contenteditable + composition 通用难题在各 WebView 表现不同。Android 各键盘 composition 事件顺序不一致（Gboard/三星/搜狗），composition 中途 reconcile 会重复字/丢字/光标跳；WebKit `compositionend` 与 keydown 顺序问题使 Enter 选词被误判换行（2026 年修复又回滚）。永久对策：自研插件一律 `view.composing` 守卫、Enter 类处理查 `isComposing || keyCode===229` + compositionend 时间窗兜底、prosemirror-view 保持新版、**真机 IME 矩阵**（iOS 拼音、Android 搜狗/Gboard/三星 × 空块首字/选词回车/长句中途切块），模拟器不算数。

**键盘/安全区【已证实】**：两端机制完全不同、Tauri 不替你处理。iOS 键盘覆盖而非缩放视口，靠 `visualViewport` 算高度给工具栏加 padding，可配 `disableInputAccessoryView` 去表单条；Android edge-to-edge 不随键盘 resize，`env(safe-area-inset-*)` 在旧 WebView 报 0，生产做法是原生 Kotlin 监听 WindowInsets 注入 CSS 变量——**大概率要写一小段 Kotlin 补丁**，且注意 `gen/android` 是生成目录、CI 重 init 会冲掉补丁，要纳入 CI 步骤。

**拖拽【已证实】**：Windows 上 `dragDropEnabled=true`（默认）时原生 OLE 拖放吞掉页内 HTML5 DnD（块拖拽排序全失效），设 false 则拿不到拖入文件路径，**同窗口不可兼得**。解法：块拖拽用 Pointer Events 自研，保留原生文件拖入。移动端长按/拖块同理 Pointer Events + 自研长按判定，真机验与长按选词的手势冲突。

**自动更新【已证实】**：tauri-plugin-updater 成熟（2.14.1），但两套签名缺一不可：Tauri minisign 更新签名强制（私钥丢失=老用户永收不到更新，最高等级保管）；OS 签名另算（macOS Apple $99/年+公证、Windows 须云 HSM/Azure Trusted Signing 约 $10/月，新签名初期仍弹 SmartScreen）。仅桌面，移动走商店。

**与 Electron【已证实】**：包体积数量级差距（空应用 Tauri 3–5MB vs Electron 268–374MB；Linux AppImage 自带 WebKitGTK 可达 128MiB 要打折）；内存 mac/Linux Tauri 占优、Windows 反转不要宣传；冷启动 Electron 反而更快、Rust 冷构建慢（CI 成本）；Electron 生态/存量验证/Node 原生模块更强，Tauri 逃生舱全是 Rust/Swift/Kotlin。Electron 仍更稳的场景：像素级一致只测一引擎、重度 Node 生态/Widevine、无 Rust 能力、只做桌面抢上市。迷谷画像（要移动端、包体积敏感、本地优先 SQLite 在 Rust 侧）正是 Tauri 占优，且五端一套代码前提下无其他现实选项。

**上架与插件【已证实】**：无针对 Tauri 的审核禁令，风险是 WebView 应用共有 Guideline 4.2；迷谷资源打包进二进制+本地优先离线是有利条件，仍要补原生表面（安全区、启动屏、分享/通知/文件导入等平台集成）。插件覆盖：dialog/notification/sql/http 等双端有；**fs 移动端仅 Partial**（dialog 返回 file:// URI，附件导入导出要单独适配）；updater/global-shortcut 等仅桌面。

来源：[Tauri releases](https://tauri.app/release/core/)、[2.0 公告](https://tauri.app/blog/tauri-20/)、[Linux 图形排查](https://tauri.app/develop/debug/linux-graphics/)、[插件总览](https://tauri.app/plugin/)、[Mac 运行时实测](https://desktopinsights.com/blog/mac-app-runtimes-2026)、[Electron vs Tauri 2026](https://www.pkgpulse.com/guides/electron-vs-tauri-2026)

## 4. SQLite FTS5 中文分词与接入

**unicode61 裸用【已证实】**：连续中文整段成一个 token，实测二字词查询全 0 命中且静默不报错——中文等于没有搜索，排除。**trigram【已证实】**：≥3 字子串精确，但二字词（中文主流查询形态）召回恒 0，索引约原表 4.2 倍，只能当兜底。

**社区扩展【已证实】**：wangfenjin/simple 最成熟（单字+拼音同位索引、jieba 查询、拼音搜索，2026 年仍发版），Rust 绑定 libsimple 可静态注册；但 C++ 交叉编译、词典分发、五端构建矩阵全自己趟，且 FTS5 表绑自定义 tokenizer 后数据库离开扩展无法查询——对「本地数据可被外部工具读」是长期负担。拼音搜索若成刚需再评估。

**推荐：应用层预分词【已证实为常见做法】**：Rust 侧 jieba 搜索模式（长词+子词）叠加汉字 bigram/unigram，空格分隔写入普通 unicode61 FTS5 表，查询同规则。实测二字词召回 100%、中位延迟 0.5–2.3ms；纯 bigram 28/28 全命中、零词典。五端一致、无原生扩展、与服务端共用规则。副作用要处理：FTS 表存分词文本，`snippet()/highlight()` 不能直接展示——原文纯文本另存、应用层高亮；分词规则变更全量重建，预留 `indexer_version` + 重建命令。jieba-rs 纯 Rust、词典嵌入 +1.9MB，但运行时内存 33–44MB、冷启约 50ms，移动端懒加载或小词典；也可一期纯 bigram 先行、后叠 jieba。

**接入选 rusqlite，不用 tauri-plugin-sql【已证实】**：插件 FTS5 可用（sqlx bundled 编译），但三硬伤——① 连接池（默认 max 10）+ JS 侧无事务原语，BEGIN/写/COMMIT 可能落不同连接致写锁悬挂 `database is locked`，多项目实锤翻车；迷谷「Yjs 更新+块表+FTS+同步队列」多表原子写不能建在时序巧合上；② 不暴露扩展加载 API；③ 每条 SQL 一次 IPC+JSON，无 prepared statement/自定义函数/backup。rusqlite 自写领域 command：单写连接 Mutex/actor 串行 + WAL + 读池，迁移用 `user_version`。sqlx 与 rusqlite 同用 libsqlite3-sys 有版本耦合，二选一不混用。

**移动端【已证实】**：用 bundled SQLite 不用系统版（版本与 FTS5 锁死自己手里）；路径运行时解析（`app_data_dir()`），禁止持久化绝对路径；WAL + `synchronous=NORMAL` + `busy_timeout=5000`；备份必须 backup API/`VACUUM INTO`（只拷 .db 丢 WAL 数据），切后台 `wal_checkpoint(TRUNCATE)`；主库不放 Caches，Android 自动云备份要配置排除或明示，避免与自有同步双写。

**服务端 Postgres【已证实】**：zhparser（SCWS）仍维护但词典定格、托管 PG 装不了；pg_jieba 上游休眠靠打包版、每连接词典内存大；pg_trgm 同病二字词用不上索引。**推荐路线 A：应用层预分词双端共用**，服务端存纯文本+分词文本，`to_tsvector('simple', segmented)` + GIN，零扩展、托管 PG 可用、召回语义与客户端一致（排序 ts_rank_cd + 标题权重逼近 BM25，不可能完全一致，能统一的是分词与召回）。pg_trgm 只做标题模糊补充。pg_bigm（2-gram）是备选但索引 5–10 倍、无词级排序。

**Yjs 进索引【已证实做法】**：无标准件，业界一致：抽纯文本 → 独立索引表 → 异步增量，索引是可重建派生数据。迷谷落地：块级索引（page_id/block_id/title/plain_text/segmented_text，命中直达块定位高亮）；客户端从 BlockNote JSON 抽、服务端从 Y.Doc 抽，两端抽取规则同一份规格+同一批 fixture 一致性测试；Yjs update 事件防抖 300–1000ms 只重抽变更块（hash 跳过未变），与块表/Yjs 状态同 rusqlite 事务；删块墓碑同步删索引；单页纯文本设上限防拖垮。

来源：[FTS5 官方文档](https://www.sqlite.org/fts5.html)、[中文搜索实测](https://menglune.com/en/news/sqlite-fts5-chinese-search)、[simple](https://github.com/wangfenjin/simple)、[libsimple](https://github.com/xuxiaocheng0201/libsimple)、[Tauri SQL 插件](https://tauri.app/plugin/sql/)、[rusqlite](https://github.com/rusqlite/rusqlite)、[RxDB Tauri 对比](https://rxdb.info/tauri-database.html)、[zhparser](https://github.com/amutu/zhparser)、[pg_trgm](https://www.postgresql.org/docs/17/pgtrgm.html)

## 5. 参考实现：Anytype / AFFiNE / AppFlowy

**共同点【已证实】**：没有一家用 Tauri（Electron+Go / Electron+Capacitor / Flutter+Rust），迷谷移动端 WebView 路线无先例可抄【推导风险】。也没有一家是「全栈宽松开源+免费无限自托管」：Anytype 应用 source-available、AFFiNE 服务端 EE 混合许可、AppFlowy 服务端已闭源按席位收费。

**形态对照【已证实】**——「同一工作区绑服务端开启同步、不迁移数据」三家只有 AFFiNE 真做到：

| | Anytype | AFFiNE | AppFlowy |
|---|---|---|---|
| 单机完整 | 最高：12 词密钥即身份、不问邮箱 | 高：本地工作区免注册无限量 | 匿名本地可用 |
| 绑联机 | **最痛**：身份绑网络，换自托管要导出→新身份→导入 | **最顺**：同一工作区原地 Enable Cloud | **痛**：登录后本地数据「消失」，切回匿名才找回 |
| 同步 | 自研 any-sync P2P+盲中继，真 E2EE | Yjs + 中心服务端，无 E2EE（官方承认） | Yrs + 中心服务端，无 E2EE（营销口径曾误导） |
| 自托管 | 一整套分布式网络（Mongo 副本集+Redis Bloom+S3+四类节点） | Docker Compose 中等重量（PG+Redis+blob） | 标准栈但闭源收费，免费档 1 席位仅 Web |
| 卖什么 | 远程存储+共享频道，不卖功能 | 云存储/成员/AI | 云席位+自托管席位+AI |

教训：Anytype 与 AppFlowy 都把本地与联机做成两个命名空间，事后补迁移全是导出导入或切模式找回，AppFlowy 还有迁移全量丢失事故（issue #8112）。**这一条必须在数据模型第一天定死**：工作区/文档 ID 本地生成全局唯一、本地用户先有稳定 ID 再被服务端账号认领合并、同步状态是工作区的属性而非类型。AFFiNE 暗坑也值得记：没 Enable Sync 时数据只在浏览器本地、用户以为已自托管——客户端必须明示每个工作区同步状态，绑定第一步就验证数据真落服务端。

**编辑器教训【已证实】**：三家自研编辑器/CRDT 各付数年税——AFFiNE BlockSuite 大文档输入延迟数百毫秒（#12675）、移动 IME 逐键盘趟（PR #15243）；AppFlowy 自研 Flutter 编辑器 CJK IME 修复横跨多年；Anytype 对象模型学习税+大页面卡顿。迷谷用 BlockNote+Yjs+Hocuspocus 站在 ProseMirror 生态肩上是对的，守住不越界：不改 BlockNote 文档模型塞白板/对象图、不装 GPL 的 XL 包、大文档与中文 IME 一期就压测。Outline（原生 ProseMirror+Hocuspocus，PG 同时存 JSON 快照与 Yjs 状态）侧面证明这条栈生产跑得通，其**双表示**值得学：Yjs 二进制为协作正本 + 结构化快照为查询正本，权限/搜索/分享查快照层；本地 SQLite 同理 Y.Doc 二进制 + FTS5 投影。

**收费与口径【推导】**：学 Anytype 切分——卖存储与协作额度，不卖单机功能；自托管不设席位墙（或墙足够高且明示），收入放官方云。许可证与加密口径第一天定档写进 README：不做 E2EE 就明说「传输加密+服务端可读、自托管数据在你手里」，绝不把服务端加密包装成端到端（AppFlowy 前车之鉴）；服务端压到单镜像 + PostgreSQL（Redis/S3 可选、本地磁盘可跑），避开 Anytype 式重型栈。

来源：[any-sync 协议](https://tech.anytype.io/any-sync/overview)、[AFFiNE 工作区文档](https://docs.affine.pro/core-concepts/elements-of-affine/workspaces)、[AFFiNE 自托管](https://docs.affine.pro/self-host-affine/)、[BlockSuite](https://www.block-suite.com/guide/overview.html)、[AppFlowy #8316](https://github.com/appflowy-io/appflowy/issues/8316)、[AppFlowy #8112](https://github.com/AppFlowy-IO/appflowy/issues/8112)

---

## 结论：风险等级与备选

| 环节 | 风险 | 主要风险点 | 备选/兜底 |
|---|---|---|---|
| BlockNote | **中** | 0.x API 漂移；数据库视图自建；大文档性能；小团队 | 锁精确版本+升级回归；二期自研数据库层；MPL 可 fork；极端情况退原生 ProseMirror（Outline 路线，工时大涨） |
| Yjs + Hocuspocus | **低-中** | 全库离线同步层自研；权限撤销/只读边角；整快照竞态 | pin 13.6+4.x；CAS+墓碑+集成测试；无更优自托管替代（y-sweet 已死、Liveblocks 托管冲突定位） |
| Tauri 2 | **中-高（移动端）** | 移动 stable 但年轻、无标杆；四引擎回归；IME/键盘/安全区原生补丁 | 桌面先行、移动随后；Electron 只救桌面救不了移动，不构成整体备选；真机矩阵预算先计入 |
| SQLite + FTS5 中文 | **低** | jieba-rs 移动内存；预分词高亮/重建 | 纯 bigram 降级；拼音刚需时评估 simple 扩展 |
| 服务端 Fastify+PG+S3 | **低** | 无结构性风险；注意单镜像别堆 Redis 等必选件 | — |
| 形态（单机↔联机） | **中** | 本地/联机命名空间一旦分裂不可逆 | 学 AFFiNE 原地 Enable；ID 本地生成、账号认领合并，第一天定死 |

## 一期最容易踩的三个坑

1. **移动端中文输入法 + 键盘**（Tauri WebView × BlockNote/ProseMirror × 各键盘 composition 差异）。桌面 Chrome 里验过不算数；iOS 选区菜单、键盘顶起、Android 安全区报 0、Enter 选词误判换行，每项都要真机。排期时先建真机 IME 矩阵并留原生补丁（Kotlin insets、iOS accessory bar）工时，不要按「Web 写一次到处跑」估。

2. **全库离线同步与元数据对账**（不是单页协作，那个 Yjs 包了）。几千页后台 pull 同步、离线建页/改树上行对账、删除墓碑拦复活、权限撤销踢连接、标题单一事实源——全是自研且互相咬合。数据模型第一天就按「同一工作区、ID 本地生成、同步是属性」定死，事后改不动（Anytype/AppFlowy 事故为证）。

3. **大文档性能与 0.x 依赖漂移**。BlockNote 无虚拟化、4,800 块有 CSS 重排实锤，单页块数软上限+子页面拆分要在一期就做产品约束并压测；同时 BlockNote 0.59、Yjs 13.6/Hocuspocus 4.x 全部锁精确版本，升级走含自定义块 schema 迁移的回归，依赖审查卡住 GPL 的 `@blocknote/xl-*` 与 block-view 不进闭源发行版。

## 一期验收待实测清单

- 真机 IME 矩阵：iOS 拼音、Android 搜狗/Gboard/三星 × 空块首字、选词回车、长句 composition 中途切块、slash 触发、选区工具栏、键盘顶起。
- 3,000–5,000 块文档打开/输入延迟（含大量自定义块）；宿主 CSS 无 `:has()`。
- 单 Y.Doc 长期编辑体积增长；同时打开 N 个 doc 的服务端 RSS；store 注入失败不丢数据不 wedged；只读连接真连验证写不进去。
- 五端 `PRAGMA compile_options` 含 `ENABLE_FTS5`；jieba-rs 中低端机冷启/内存；预分词索引体积比（目标 ≤ 原文 2.5 倍）与二字词召回（真实中文语料）；同查询客户端 vs 服务端召回集差异率。
- WAL 切后台/被杀恢复；Windows 块拖拽（Pointer Events）与文件拖入并存；Linux WebKitGTK 白屏兜底开关。
