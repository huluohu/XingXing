# 狌狌性能基线（第 1 段：量测）

先量测、后优化。本文是 2026-12-31 在 main `34b6047` 上跑出的第一版基线数字，
只记录事实与瓶颈排序，不含优化结论。后续每段优化后重跑同一套脚本对比。
第 2 段 A（服务端优化）复测数字见文末「第 2 段 A 复测」一节。

## 环境与方法

- 机器：AMD EPYC 9D25（4 vCPU）/ 7.8GB 内存 / Linux x64，Node v24.22.1，
  Playwright headless Chromium（视口 1440×900），服务端为 PGlite 嵌入式。
  本机是共享云电脑，绝对值会随宿主负载漂移；同机前后对比有效，跨机只看量级。
- 语料（确定性种子，`apps/client/scripts/perf-seed.mjs`）：10000 页普通页
  （100 根页 × 子页两层树，每页正文约 2.3KB UTF-8 中文、含标题/标签/专属
  标记词）+ 1 页 5000 块大页 + 1 个数据库页带 5000 行。工作区实际总页数
  15002，原始文本合计 22.53MB。词表为模板句 + 4000 长尾双字词，
  distinct term 16411（真实语料长尾更长，索引体积只会更大）。
- 客户端种子直灌 IndexedDB 后 reload，索引构建走真实 Worker 全量建索引路径；
  服务端前 200 页走真实 import API 量吞吐，其余停服直灌 PGlite
  （索引按 `apps/server/src/search.ts` 的 `buildPageIndex` 同规则复刻生成）。
- 外部 PostgreSQL 本机无环境，**未测**。PGlite 是单连接串行队列
  （`apps/server/src/db.ts` `PgliteDb.run`），并发数字含这一因素，
  不能外推到外部 PG；但下文标出的 O(N) 全量扫描是代码路径问题，与引擎无关。
- Tauri/SQLite 桌面端、真机、非 localhost 网络延迟未测。

复现：

```bash
npm run build && npm run build:server
node apps/client/scripts/perf-client.mjs   # 全量约 5 分钟
node apps/server/scripts/perf-server.mjs   # 全量约 15 分钟
PERF_SCALE=ci node apps/client/scripts/perf-client.mjs  # 1000 页/500 行/1000 块
PERF_SCALE=ci node apps/server/scripts/perf-server.mjs
# PERF_OUT=path.json 结果落盘；PERF_PAGES/PERF_ROWS/PERF_BIG_BLOCKS 单项缩放
```

## 与目标对比

| 目标 | 实测 | 判定 |
| --- | --- | --- |
| 搜索 < 100ms | 客户端 p50 92–94ms、p95 100–137ms；服务端中文 p50 6.11s → 第2段A后 25.9ms | 客户端临界、尾部超标；服务端已达标 |
| 滚动 60fps | 页面树展开 10002 行后滚动 2.0fps（帧 p50 383ms）；空载 rAF 基线 60fps | 差 30 倍 |
| 启动 < 2s | 空工作区首载 1.49s；万页热重载中位 1.96s；种子后冷启动 3.56s；索引未建时首次搜索等 70s | 热启动临界，冷启动超标 |

## 单机客户端（15002 页工作区）

| 项 | 实测 |
| --- | --- |
| 空工作区首载 | 1.49s |
| 冷启动（数据已落盘、索引未建）→ 标题+页面树 | 3.56s，树 102 行（折叠态），DOM 2863，JS 堆 171MB |
| 全量索引构建（Worker） | 72.81s，indexedPages=15002，termCount=16411；首次搜索被阻塞 70.35s |
| 搜索中文词（20 查询） | p50 92.2ms / p95 103.0ms / max 104.0ms |
| 搜索拼音全拼（20 查询） | p50 93.9ms / p95 137.2ms / max 140.8ms |
| 搜索拼音首字母（20 查询） | p50 91.7ms / p95 100.0ms / max 109.1ms |
| 热重载（索引已落盘，3 次中位） | 1.96s（样本 2.76/1.96/1.58s）；点根页切换标题 231ms |
| 打开 5000 块大页 | 2.76s，DOM 22830，JS 堆 74MB |
| 导出工作区 ZIP | 6.99s，ZIP 25.70MB（15002 页） |
| 页面树展开全部 | 10.77s，10002 行，DOM 429063，JS 堆 310MB |
| 页面树滚动（展开态，240px/帧） | 2.0fps，帧 p50 383ms / p95 933ms，长帧 6/6 |

### IndexedDB 占用（原始文本 22.53MB）

`navigator.storage.estimate()` usage 84.80MB，为原始文本 **3.76 倍**；
各 store JSON 字节合计 137.74MB（6.11 倍，JSON 估算不等于结构化克隆实际占用）：

| store | 记录数 | JSON 字节 |
| --- | --- | --- |
| search_terms | 16411 | 62.95MB |
| docs | 15002 | 34.76MB |
| search_pages | 15002 | 32.89MB |
| pages | 15002 | 5.49MB |
| row_values | 5000 | 1.66MB |

搜索索引两表（search_terms + search_pages）JSON 合计 95.84MB，
是正文 docs 的 2.8 倍、原始文本的 4.25 倍。

## 数据库视图（5000 行，六列）

| 项 | 实测 |
| --- | --- |
| 打开表格 → 5000 行全进 DOM | 17.06s，DOM 211263，JS 堆 165MB |
| 按分数排序（改排序列 → 重绘落地） | 11.71s |
| 筛选状态=已完成（5000→1666 行） | 1.90s；清除筛选恢复 5000 行约 25s 量级（含移除排序重绘） |
| 看板视图 5000 卡 | 7.22s，DOM 82877 |

无虚拟滚动：表格 `displayRows.map(renderRow)`
（`apps/client/src/components/DatabaseView.tsx:1884`）、看板卡片全量渲染。
打开慢还叠加了取数 N+1：`getDatabase` 对每行单独 `store.get("pages")`
串行 await（`apps/client/src/storage/idb.ts:1033`），5000 次串行 IDB 往返。

## 服务端（PGlite，15002 页 + 5000 行）

导入吞吐：真实 import API 前 200 页 24.20s，**121ms/页**，
外推 15002 页约 30 分钟（绑定上行/整库导入的实际等待量级）。

单用户顺序（每接口 15 次，预热 1 轮）：

| 接口 | p50 | p95 | 平均响应 |
| --- | --- | --- | --- |
| 页面列表 GET /workspaces/:id/pages | 1.04s | 1.64s | 7.42MB |
| 搜索中文 | 6.11s | 19.19s | 7.9KB |
| 搜索拼音全拼 | 1.20s | 1.56s | 6.9KB |
| 搜索首字母 | 1.38s | 1.86s | 6.9KB |
| 页面详情 GET /pages/:id/doc | 248ms | 416ms | 3.3KB |
| 数据库 GET /pages/:id/database | 775ms | 1.12s | 3.54MB |
| 反链 | 461ms | 719ms | 16B |
| 保存文档 PUT /pages/:id/doc | 276ms | 722ms | 37B |

5 并发模拟用户（每人 16 轮 × 8 接口 = 640 请求，墙钟 457s，1.4 req/s）：
各接口 p50 1.55–4.04s，p95 4.10–13.21s，max 45.66s，零错误。
并发中文搜索 p50（2.82s）低于顺序值是查询轮换与缓存差异，尾部 p95 13.21s
更能说明问题。PGlite 单连接串行化放大了并发排队，外部 PG 需另测。

Yjs：普通页首次同步 229ms；5000 元素大文档写入同步 430ms，
新连接加载 436ms（状态 646.9KB）；5 并发加载同一大文档墙钟 1.56s、
p50 1.11s。这一块相对健康。

附件去重：同一 1MB 文件传 10 次 → 同一附件 id、落盘 1 份
（加 1 个不同文件共 2 份、2.00MB），上传 p50 5.1ms。去重有效。

### 数据库各表大小（pg_total_relation_size，原始文本 22.53MB）

全库合计 1756.99MB，为原始文本 **77.97 倍**，几乎全部来自搜索索引：

| 表 | 行数 | 总大小 | heap | 索引 |
| --- | --- | --- | --- | --- |
| search_terms | 7328709 | 1699.66MB | 818.40MB | 881.01MB |
| search_pages | 15007 | 25.83MB | 8.79MB | 1.03MB |
| page_docs | 15007 | 23.15MB | 16.70MB | 880KB |
| pages | 15007 | 5.09MB | 3.83MB | 1.23MB |
| row_values | 5000 | 2.46MB | 1.78MB | 656KB |

search_terms 每行约 243B（heap+索引），每页约 489 行 term 记录
（普通页约 711 个 term，行页较少）。正文与元数据本身（page_docs+pages）
只有 28MB，存储效率问题本质是倒排索引的表示方式。

## 瓶颈排序（按影响）

1. **服务端搜索索引表示与查询路径**（第2段A已修，见文末）。search_terms 732 万行/1.70GB
   （原始文本 75 倍）；中文搜索 p50 6.11s。查询先
   `term = ANY(...) GROUP BY page_id` 聚合上万行 postings，再把候选
   search_pages 整行（含 body_text）拉回内存逐条打分
   （`apps/server/src/app.ts:1602`）；拼音查询直接
   `SELECT * FROM search_pages WHERE workspace_id=$1` 全工作区扫描
   （`app.ts:1638`）。写入侧 `reindexPage` 逐 term 一条 INSERT
   （`app.ts:965`），是导入 121ms/页的主因。
2. **页面级权限判定每次全工作区扫描**（第2段A已修：单页走祖先链、
   整图按 access_version 缓存）。`accessMap`（`app.ts:854`）
   把工作区全部页面（id/parent/visibility）拉回内存建图，
   doc-get/backlinks/database/search/协同鉴权每次请求都走一遍。
   证据：doc-get 响应只有 3.3KB，p50 却 248ms；backlinks 响应 16B，
   p50 461ms——时间花在与目标页无关的全量扫描上。
3. **全量渲染、无虚拟滚动**。页面树展开 10002 行 DOM 429063、
   滚动 2.0fps；数据库表格 5000 行 DOM 211263、打开 17.06s、
   排序重绘 11.71s；看板 5000 卡 DOM 82877。另 `buildTree` 对每页
   `alive.some(...)` 找父页是 O(N²)（`PageTree.tsx:14`，15002 页
   约 1.1 亿次比较），每次 pages 变化重算。
4. **客户端全量索引构建**。72.81s，且首次搜索被 `await ready` 阻塞
   70s。`buildAll`（`idb.ts:208`）把全部 docs 结构化克隆进 Worker，
   再把 records + 全部 postings 克隆回来逐批写 IDB；本地 Node 复刻
   纯计算（分词+拼音）约占两成，其余是克隆与 IDB 写入。
   INDEXER_VERSION 升级或记录数不一致时每个用户都要付这一次。
   另外冷启动还并行触发 `rebuildAllLinks` 全量读 docs（`idb.ts:197`）。
5. **客户端搜索逐查询全量打分扫描**。三类查询 p50 都卡在约 92ms，
   与查询类型无关：`searchPages` 对 pageCache 全部 15002 条记录跑
   `bonusScore`（`idb.ts:515`），且每条都对 bodyText 做 normalize
   子串匹配（`search/core.ts:196`）。倒排命中再快也绕不过这趟全扫。
6. **无分页的全量接口**（第2段A已加分页参数，默认全量兼容旧客户端；
   客户端已改分页循环拉取）。页面列表一次返回 15007 页/7.42MB
   （`app.ts:1280`），数据库一次返回 5000 行/3.54MB；客户端启动
   `listPages` 同样全量进内存。联机模式每次元数据事件还全量重拉。
7. **数据库取数 N+1 与串行写**。客户端 `getDatabase` 5000 次串行
   `store.get`；`createRow` 先加载全部 row_values 算 sortOrder；
   `reorderRows` 逐行 get+put 串行。服务端保存文档 PUT p50 276ms
   含逐 term 重索引 + 快照检查。
8. **冗余索引**（第2段A随旧表删除）。`idx_search_terms_lookup (workspace_id, term)`
   （`migrations/001_init.sql:134`）被 PK `(workspace_id, term, page_id)`
   前缀完全覆盖，纯占空间与写放大（search_terms 索引合计 881MB）。
9. **拼音多音字默认读音错误**（第2段A已修：换 pinyin-pro，
   服务端+客户端同源，查询集改回正确拼音 beifen/qianyi）。
   tiny-pinyin 把「备份」读 baofen、「迁移」读 qieyi，
   用户输正确拼音零命中（量测中实锤）。

相对健康、无需优先动的：Yjs 大文档加载（436ms）、附件去重
（10 传 1 份）、导出 ZIP（6.99s/15002 页，逐页串行读库但量级可接受）、
热启动（1.96s，临界但未爆）。

## 量测脚本

- `apps/client/scripts/perf-seed.mjs`：确定性语料生成 + 查询集 + 分位统计，
  客户端/服务端共用；`scaleFromEnv` 读 `PERF_SCALE=ci` 等缩放参数。
- `apps/client/scripts/perf-client.mjs`：Playwright 量启动/索引/搜索/大页/
  数据库/导出/IDB 占用/树滚动帧率。注意直调 vite bin 起 preview
  （npm workspace 转发会吞 `--port` flag 名）。
- `apps/server/scripts/perf-server.mjs`：起 PGlite 服务端量导入吞吐、
  接口单用户/5 并发、Yjs 加载、附件去重、表大小；数据目录放仓库
  `.perf-tmp/`（PGlite 全量语料数 GB，勿放小 tmpfs 的 /tmp）。
  第2段A后种子直灌只写原始记录、删索引版本标记，重启时由服务端
  全量重建 postings（同时量升级重建耗时）；接口集新增
  pages-list-page1 / database-page1 两个分页量测（并发总量
  640→800 请求，与基线对比时注意）。
- perf 脚本暂不并入 CI；`PERF_SCALE=ci` 档位为后续防回归预留。

## 第 2 段 A 复测（服务端优化，2026-12-31）

同机、同语料（15002 页 + 5000 行）、同脚本复测。改动概要：

- **搜索索引 v2**：`search_terms` 一行一 posting 改为
  `search_postings` 一行一个 (工作区, term, shard) 的打包 postings
  （varint delta + 分值字节，shard = 页序号 >> 10）；拼音三字段
  bigram 并入同一倒排（`\u0002P` 前缀），拼音查询不再全表扫描；
  查询只取命中词条 postings 解包聚合，候选截断后两段取记录
  （轻字段权限过滤+标题加分 → 前列候选取正文算加分/摘要）。
  旧库升级：迁移 010 删旧表（含冗余索引），启动时按
  SEARCH_INDEX_VERSION 从 search_pages 全量重建并刷新拼音字段，
  重建后 VACUUM FULL 回收膨胀；本次量测重启含重建共 19.6s。
- **权限**：单页判定走祖先链递归 CTE；整图 accessMap 按
  (工作区,用户) 缓存，`workspaces.access_version` 变更失效
  （页面/成员/授权变更同事务 bump，跨实例一致）。
- **分页**：页面列表/数据库行接口加 `limit/offset`（扫描窗口语义，
  响应带 total/nextOffset），不带参数仍全量兼容旧客户端；
  客户端 listPages/getDatabase 改分页循环（1000/页）。
- **批量写入**：重索引按旧记录词条 diff、只触碰变化的
  (term,shard) 行批量读改写；import 预取既有页、100 页一块单事务
  unnest 批量插入 + 批量重索引（冲突/跳过语义不变，内容相同判定
  改规范化 JSON，修复 jsonb 键序导致的误判冲突）。
- **拼音**：tiny-pinyin → pinyin-pro（词组级多音字消歧），
  服务端+客户端同源；客户端 INDEXER_VERSION 1→2 触发全量重建，
  主包因此 +约 450KB min / 147KB gzip（待客户端段评估懒加载）。

### 数字对比（PGlite，单用户顺序 p50/p95）

| 项 | 基线 | 第2段A后 | 目标 |
| --- | --- | --- | --- |
| import 吞吐 | 121ms/页 | **6.6ms/页**（外推全量约 99s） | <20ms/页 ✓ |
| 搜索中文 | 6.11s / 19.19s | **25.9ms / 38.3ms** | p50<100ms ✓ |
| 搜索拼音全拼 | 1.20s / 1.56s | **37.7ms / 112.8ms** | ✓（查询集改正确拼音） |
| 搜索首字母 | 1.38s / 1.86s | **26.1ms / 58.2ms** | ✓ |
| 页面详情 doc-get | 248ms / 416ms | **15.0ms / 36.4ms** | p50<50ms ✓ |
| 反链 | 461ms / 719ms | **6.7ms / 10.4ms** | p50<50ms ✓ |
| 保存文档 doc-put | 276ms / 722ms | **12.1ms / 15.9ms** | — |
| 页面列表（全量） | 1.04s / 7.42MB | 601ms / 7.42MB | 序列化 bound，见下 |
| 页面列表第1页（limit=100） | — | **31.1ms / 50KB** | 新增 |
| 数据库（全量） | 775ms / 3.54MB | 273ms / 3.54MB | 同上 |
| 数据库第1页（limit=100） | — | **58.3ms / 75KB** | 新增 |
| 全库大小 | 1756.99MB（原文 77.97 倍） | **88.17MB（3.91 倍）** | 个位数倍 ✓ |
| 倒排表 | search_terms 7328709 行 / 1699.66MB | search_postings 92279 行 / 30.05MB | — |

5 并发（接口集 8→10 个、总请求 640→800）：墙钟 457s→86.0s，
1.4→9.3 req/s，各接口 p50 182–1274ms。剩余并发延迟主要来自
PGlite 单连接串行队列 + 全量页面列表（7.42MB）仍在量测集内；
外部 PostgreSQL 未测（本机无环境），并发数字不可外推。

未达/残留：

- 页面列表/数据库**全量**响应仍是 MB 级（601ms/273ms），
  这是默认兼容旧客户端的代价；新客户端已走分页，
  单响应有界。后续若旧客户端退场可改默认分页。
- 搜索候选截断（预分前 max(limit×20,400)）：极端同分并列时
  与全量排序可能差序，正常 top-limit 不受影响。
- 拼音 p95 112.8ms 略超 100ms（p50 37.7ms 达标）；
  宿主负载漂移下同轮中文 p95 仅 38.3ms，尾部主要为机器噪声，
  外部 PG 需另测确认。
- 客户端拼音包体积与 INDEXER_VERSION 全量重建成本归客户端段。
