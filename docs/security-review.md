# 安全审查与加固记录

静态审查（服务端 API / 剪藏抓取 / 同步 / 客户端导入导出 / 部署面）发现
的问题与修复账。防御性回归脚本 `apps/server/scripts/verify-security.mjs`
（67 项断言，已并入 CI 服务端测试步）逐项验证修复成立；相关既有回归
m2a / m2c / p2b / p2b-comments / p2c-server / mcp / ai-proxy / p1-security
全过（数字见文末）。

威胁模型简述：自托管单实例、多用户工作区；攻击者面包括未登录访客、
低权限工作区成员、被剪藏的恶意网页、诱导已登录用户打开的链接、
导入包（ZIP/绑定上行数据）、反向代理之后的伪造请求头。单机模式
无服务端面，不在本文范围（客户端导入导出与 Tauri CSP 除外）。

## 高

### 1. 快照查看同源打开（存储型 XSS 放大器）

- 发现：原文快照 HTML 清洗后存附件，查看时转 `blob:` URL 新窗口打开。
  blob 与应用同源，清洗器一旦漏网，脚本即可同源读 token、调 API。
  清洗器本身也有缺口：协议判定不做控制字符归一化（`java\tscript:`
  类可绕）、`data-src` 无校验直接提升为 `src`。
- 修复：查看改为应用内沙箱 iframe `srcdoc`、`sandbox=""`（无
  allow-scripts、无 allow-same-origin，不透明源）；清洗器 URL 属性
  （href/src/xlink:href/action/background/poster/data/data-src 等）
  先剥全部 C0/DEL/空白再按协议白名单判定（href 只收
  http/https/mailto/tel/相对，src 只收 http/https 与
  data:image|audio|video|font/相对），`on*`/`srcdoc`/`formaction`/
  `ping`/危险 style 一并剥；服务端快照路由 CSP 沙箱保留为第三层。
- 残余：快照内外部图片/CSS 仍会加载（保真需要），可被原站感知
  查看行为（IP/时间）；脚本不执行、摸不到应用存储与 DOM。

### 2. `?clip=` 预填自动开剪（CSRF 式服务端抓取）

- 发现：任意站点拼 `https://<实例>/?clip=<内网或任意URL>` 诱导已
  登录用户打开即自动触发服务端抓取（SSRF 防护挡内网，但仍可替
  攻击者抓公网、耗配额、往知识库塞内容）。
- 修复：`?clip=` 只预填链接并明示「确认后点剪藏才会抓取」，必须
  用户亲手点击才执行（**行为变化**，bookmarklet 多一次点击）。

## 中

3. **PDF 批注 upsert 跨页串改**：`ON CONFLICT(id) DO UPDATE` 无
   page_id 守卫，知道批注 id 即可从自己有权的页改他人页批注。
   修复：`WHERE pdf_annotations.page_id=EXCLUDED.page_id`，无行
   返回回 409（白板元素此前已有同款守卫）。
4. **导入评论冒充作者 / identical 分支越权塞评论**：绑定上行导入
   采信包内 authorId/authorName（成员 id 即可冒充）；同 id 同内容
   页走 identical 分支不查页面权限，可往他人 private 页塞评论。
   修复：作者 id 与显示名一律强制为导入者账号；identical 分支
   须对该页有 edit 权限才导入评论（报告新增 commentsSkipped）；
   线程 id 已属其他页面整条跳过。
5. **邀请 maxUses 竞态 / 首用户双管理员**：邀请先查后增、并发可
   超发；首用户「数用户→定管理员」无锁，并发双注册可同为管理员
   且绕过注册关闭。修复：条件 UPDATE 原子占用名额（注册路径与
   建号同事务，占用失败整单回滚）；注册事务内
   `pg_advisory_xact_lock` 串行化并锁内复检注册开关。
6. **无改密接口 / refresh 重用无检测**：新增
   `POST /api/auth/change-password`（校验旧密码、改后吊销其他
   全部会话、当前会话与 API Key 不受影响，设置页新增「账号」
   页签）；refresh 轮换旧 token 哈希留档
   （`refresh_token_history`，迁移 `011_session_family.sql`——
   **010 预留性能专项，合并时核对序号**），旧 token 再出示即
   整族吊销并回 `refresh_reuse`。并发双刷用条件更新防双发。
   **行为变化**：旧 refresh 被重放（哪怕是客户端 bug 重试）会
   把该登录链全部踢下线，需重新登录。
7. **日志 redact 漏 `/api/invites/<token>`**：补打码（原有
   /s/、/invite/、query token 打码保留）。
8. **CSV 公式注入**：数据库导出 CSV 单元格以 `= + - @`（或前导
   空白后接）开头加前导单引号中和，Excel/Sheets 按文本显示。
9. **ZIP 导入无上限 / 导出文件名穿越**：导入加条目数（5000）、
   单条解压（100MB，中央目录声明预检 + 流式解压实测）、总量
   （512MB）上限；导出 `safeName` 中和纯点段（`.`/`..`）、
   前导点、尾随点空格与 Windows 保留名（CON/PRN 等）。
10. **Tauri CSP 为 null**：设定与服务端 APP_CSP 同口径的 CSP
    （另放行 asset/ipc 协议），dev 专用 devCsp 不挡 Vite HMR。
    未做真机验证（本机无桌面构建环境），发布前需在三平台冒烟。
11. **SW 缓存分享/邀请页**：Service Worker 对 `/s/`、`/invite/`
    一律直通不缓存、不走离线壳回退（此前导航 network-first 会把
    分享页 HTML 写进 index 缓存槽）。
12. **publicBase 信任 Origin**：分享/邀请链接域名可被伪造 Origin
    污染。修复：只用 PUBLIC_URL 或 Host（字符白名单），
    x-forwarded-* 仅 TRUST_PROXY 开启时采信。
13. **MCP 批处理无上限**：JSON-RPC 数组批处理上限 50 条。
14. **SSRF IPv6 内嵌私有不全**：`isPrivateIp` 改为解析 8 组后
    判定，补 IPv4-compatible（`::a.b.c.d`）、NAT64
    （64:ff9b::/96 与 64:ff9b:1::/48）、6to4（2002::/16）、
    Teredo（2001::/32 服务器+客户端取反）、100::/64、ORCHID。
15. **安全头不全**：全局补 `X-Content-Type-Options: nosniff`、
    `Referrer-Policy: no-referrer`（防分享/邀请 token 经 Referer
    泄露给外链图片）、`X-Frame-Options: SAMEORIGIN`、
    `Permissions-Policy`（camera/mic/geo/payment/usb 关），
    HTTPS 时发 HSTS（max-age=31536000; includeSubDomains）。
16. **无条件信任 X-Forwarded-***：新增 `TRUST_PROXY` opt-in
    （默认关；`1` 全信任、数字为跳数、逗号列表为代理 IP/CIDR，
    同时传 Fastify trustProxy 与手读 forwarded 头的判定）。
    **行为变化**：套反代的部署需显式设 `TRUST_PROXY=1`，否则
    分享 cookie Secure 判定、链接域名、限速 IP 不再采信
    forwarded 头（README 与 compose 已同步说明）。设了
    `PUBLIC_URL=https://…` 的部署不受影响。
17. **sourceUrl 无协议校验**：PATCH 与导入只收 http/https
    （PATCH 非法回 400，导入非法置空）；客户端属性行渲染也只链
    http/https（存量脏数据兜底）。
18. **Webhook 响应体整读 / WS 无帧上限**：投递响应只读弃前
    64KB 即取消；WebSocketServer `maxPayload` 8MB。
19. **深层嵌套递归无上限**：分享 SSR renderBlocks/renderInline、
    search extractText/extractLinks、服务端与客户端 markdown
    转换、剪藏 DOM 遍历、extractDataUrls、导出页面树递归均加
    深度上限（32–128 层不等，超深截断不崩）。
20. **附件凭 id 跨页可读**：此前同工作区成员凭附件 id 即可读
    private 页附件并铸造签名 URL。修复：附件被页面引用（快照/
    PDF/封面/正文内嵌/白板）时，Bearer 直读与铸造签名 URL 须
    对至少一个引用页有查看权；未引用附件仅上传者与工作区
    admin/owner。**残余**：已铸造的签名 URL（365 天）仍是能力
    凭证——文档内嵌图片与公开分享页图片靠它加载，泄露即能读
    该附件，不要外发；缩短有效期会烂图，取舍保留并明示。

## 低

- 分享密码最小 6 位（此前 1 位也可）；分享面板 placeholder 明示。
- bcrypt 72 字节：注册/改密/分享密码超 72 字节明确拒绝并提示
  （此前静默截断，改尾巴也能登录）。
- compose 容器加固评估后启用：`cap_drop: [ALL]`、
  `no-new-privileges`、`read_only: true` + tmpfs /tmp（进程已是
  node 非 root、只写 /app/data 卷）。本机无 Docker 未做运行时
  验证；部署若需写其他路径，删 read_only 即可（compose 内已注）。

## 行为变化汇总

- `?clip=` 只预填、须点击确认才剪藏（第 2 项）。
- `TRUST_PROXY` 默认关，套反代需显式开启（第 16 项）。
- 改密吊销其他会话；refresh 旧 token 重放整族吊销（第 6 项）。
- 注册安全默认（首用户后关闭开放注册）已在前批落地，本批只补
  并发锁，未改语义。
- 导入评论作者显示为导入者（此前可显示包内作者名）。
- 分享密码最短 6 位；超 72 字节密码被拒绝。

## 残余风险与未验

- DNS 重绑定 TOCTOU：剪藏/Webhook/AI 代理校验与连接之间仍有
  窗口（fetch 不暴露对端 IP 无法钉扎），逐跳复检/拒重定向已做，
  见 clip.ts 头注。
- 签名附件 URL 能力凭证（第 20 项残余）；分享链接同理。
- 依赖审计未验：本机 `npm audit` 端点被出口代理策略拦截
  （audit endpoint error），`cargo audit` 不可用（无 cargo）。
  依赖版本以 package-lock 为准，建议 CI 或可联网环境补跑。
- Tauri CSP、compose read_only 未做运行时验证（无桌面/Docker
  环境），发布冒烟时确认。
- access token 有效期 7 天、refresh 90 天轮换，未缩短（可用性
  取舍）；改密/重用检测是主要吊销手段。

## 验收记录（本批）

- `verify-security` 67/67（单元 + 源码断言 + 双实例行为断言）。
- 回归：m2a 40/40（新增 refresh 重用整族吊销断言）、m2c 69/69、
  p2b 50/50（新增快照沙箱 + ?clip= 预填断言）、p2b-comments
  42/42、p2c-server 47/47、mcp 34/34（修 P2 入口收纳后脚本
  未跟上的存量问题）、ai-proxy 14/14、p1-security 37/37。
- 构建：客户端 `npm run build`、服务端 `npm run build:server` 过。
